# API surface

## Imports

Each export has a single import path, the subpath of its area:

| Import from               | Exports                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loxone-ts-api`           | `LoxoneClient`, `LoxoneClientState`, the client options, events and log level types, and the MFA code providers                                                                                   |
| `loxone-ts-api/errors`    | `LoxoneError`, `LoxoneAbortError`, `LoxoneAuthError` and its `LoxoneAuthErrorKind`, `LoxoneControlError`, `LoxoneFileError`, `LoxoneStateError`, `LoxoneTimeoutError`, `UnsupportedFirmwareError` |
| `loxone-ts-api/events`    | `LoxoneEvent`, `LoxoneStateEvent`, `LoxoneValueEvent`, `LoxoneTextEvent`, `LoxoneDayTimerEvent`, `LoxoneWeatherEvent`, `formatEvent`                                                              |
| `loxone-ts-api/structure` | `LoxoneStructure`, `Control`, `ControlCommand`, `State`, `Room`, `Category`, `UUID`, the `find()` and `describe()` result types, and the structure file types                                     |
| `loxone-ts-api/messages`  | `TextMessage`, `FileMessage`                                                                                                                                                                      |

Other files in `dist` can't be imported. Subpath imports need `moduleResolution` set to `node16`, `nodenext` or `bundler` in `tsconfig.json`.

```ts
import { LoxoneClient } from 'loxone-ts-api';
import { type LoxoneEvent, LoxoneValueEvent } from 'loxone-ts-api/events';
```

## Architecture

`LoxoneClient` is the only entry point. Classes marked `internal` are not exported and may change in any release.

```mermaid
classDiagram
  direction TB
  class LoxoneClient {
    <<EventEmitter>>
    +state
    +token
    +tokenValidUntil
    +controls
    +states
    +rooms
    +structureFile
    +options
    +connect(options)
    +disconnect(options)
    +getStructureFile()
    +parseStructureFile()
    +enableUpdates()
    +control(uuid, command)
    +sendTextCommand(command)
    +sendFileCommand(filename)
    +find(searchString)
    +describe(control)
    +checkToken(token)
    +refreshToken()
    +setLogLevel(level)
    +addUuidToWatchList(uuid)
    +removeUuidFromWatchList(uuid)
  }
  class Connection {
    <<internal>>
    establish(target, options)
    activate()
    refreshToken()
    killToken()
    sendCommand(command)
    close(reason)
    closed
  }
  class KeyExchange {
    <<internal>>
    exchange(transport)
  }
  class TokenCommands {
    <<internal>>
    acquireToken(password, otpCode)
    authenticateWithToken(token)
    refreshToken(token)
    killToken(token)
  }
  class TokenRefresher {
    <<internal>>
    start()
    stop()
  }
  class TokenCache {
    <<internal>>
    current
    identify(serialNr)
    find()
    save(token, renewed)
    discard()
  }
  class TokenStore {
    <<internal>>
    identify(serialNr)
    load()
    save(token, validUntil)
    remove()
  }
  class WebSocketTransport {
    <<internal>>
    open(url, options)
    close(reason)
    sendEncryptedTextCommand(command)
    startKeepAlive()
  }
  class MessageDecoder {
    <<internal>>
    decode(data, isBinary)
  }
  class CommandChannel {
    <<internal>>
    resolve(control, response)
    rejectAll(reason)
  }
  class EventDispatcher {
    <<internal>>
    watch(uuids)
    unwatch(uuids)
    dispatch(events, emit)
  }
  class LoxoneStructure {
    +rooms
    +categories
    +controls
    +states
    +load(file)
    +statesWithUuid(uuid)
    +find(searchString)
    +describe(control)
  }
  class Control {
    +uuid
    +name
    +type
    +room
    +parent
    +states
    +command(command)
  }
  class State {
    +uuid
    +name
    +parentControl
    +latestEvent
  }
  class ClientStateMachine {
    <<internal>>
    transition(state)
  }
  class MfaLoginFlow {
    <<internal>>
    requestCode(error, previous, signal)
  }
  class Backoff {
    <<internal>>
    next()
    reset()
  }

  LoxoneClient *-- "0..2" Connection : new one per attempt, the current one and the local upgrade
  LoxoneClient *-- EventDispatcher
  LoxoneClient *-- LoxoneStructure
  LoxoneClient *-- ClientStateMachine
  LoxoneClient *-- Backoff : between attempts
  LoxoneClient *-- TokenCache
  LoxoneClient *-- MfaLoginFlow
  TokenCache ..> TokenStore : if persistence is enabled
  Connection *-- "1..*" WebSocketTransport : one per authentication round
  Connection *-- KeyExchange
  Connection *-- TokenRefresher
  Connection ..> TokenCommands : authenticates with
  Connection ..> TokenCache : finds and saves the token
  Connection ..> MfaLoginFlow : asks for a login code
  TokenCommands ..> WebSocketTransport : sends commands
  WebSocketTransport *-- MessageDecoder
  WebSocketTransport *-- CommandChannel
  EventDispatcher ..> LoxoneStructure
  EventDispatcher ..> State : sets latestEvent
  LoxoneStructure *-- "*" Control
  Control *-- "*" State
  Control ..> ControlCommand : creates
  LoxoneClient ..> ControlCommand : sends via control()
```

Each connection attempt is a `Connection` that owns everything it needs: its websockets, key exchange, authentication and token refresh. It cleans them up when it fails or closes, and is never reused. `LoxoneClient` only orchestrates: it runs one attempt after another, waiting with a backoff in between, keeps the token in a `TokenCache` that every attempt reuses, and derives its state from the attempt through `ClientStateMachine`, which rejects illegal transitions. Events flow from the current `Connection`'s `WebSocketTransport` through `LoxoneClient` and `EventDispatcher` to the client's events. `MessageDecoder` resolves the `State` of each value and text event from `LoxoneStructure`.

### Events and errors

```mermaid
classDiagram
  direction TB
  class LoxoneEvent {
    <<abstract>>
    +uuid
    +date
  }
  class LoxoneStateEvent {
    <<abstract>>
    +state
  }
  class LoxoneValueEvent {
    +value
  }
  class LoxoneTextEvent {
    +text
  }
  LoxoneEvent <|-- LoxoneStateEvent
  LoxoneStateEvent <|-- LoxoneValueEvent
  LoxoneStateEvent <|-- LoxoneTextEvent
  LoxoneEvent <|-- LoxoneDayTimerEvent
  LoxoneEvent <|-- LoxoneWeatherEvent

  class LoxoneAuthError {
    +kind
  }
  Error <|-- LoxoneError
  LoxoneError <|-- LoxoneAuthError
  LoxoneError <|-- LoxoneStateError
  LoxoneError <|-- LoxoneTimeoutError
  LoxoneError <|-- LoxoneControlError
  LoxoneError <|-- LoxoneFileError
  LoxoneError <|-- UnsupportedFirmwareError
  LoxoneError <|-- LoxoneAbortError
```

See [Errors](#errors) for when each error is thrown.

## `LoxoneClient`

Key entrypoint to the module.

```ts
    LoxoneClient(
        address: string,
        username: string,
        password: string,
        clientOptions?: LoxoneClientOptions
    )
```

### Parameters

| parameter                             | description                                                                                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| address                               | IP address, hostname, URL or MAC address of the Loxone Miniserver                                                                                                                    |
| username                              | username to use                                                                                                                                                                      |
| password                              | password for the user                                                                                                                                                                |
| clientOptions.autoReconnectEnabled    | optional parameter to override the default behavior of automatically reconnecting on failure/disconnection                                                                           |
| clientOptions.keepAliveEnabled        | optional parameter to override the default behavior of enabling a 15 second keepalive                                                                                                |
| clientOptions.messageLogEnabled       | optional parameter to override the default behavior of enabling a logging of messages and responses                                                                                  |
| clientOptions.logAllEvents            | optional parameter to log all value and text update events to the console                                                                                                            |
| clientOptions.logLevel                | optional log level, a `LogLevel` of `node-ansi-logger` or its name, e.g. `'debug'`, defaults to the level of `clientOptions.logger`, or `'info'`                                     |
| clientOptions.logger                  | optional `AnsiLogger` to log to instead of a logger created by the client, its level is only changed when `clientOptions.logLevel` is set                                            |
| clientOptions.maintainLatestEvents    | optional parameter to override the default behavior of maintaining the latest event for each control                                                                                 |
| clientOptions.clientUuid              | optional parameter to override the default client UUID of '11fecda8-c89a-48fb-8209-45ed851e81c7' used during authentication                                                          |
| clientOptions.tokenType               | optional parameter selecting the token type to request, `"web"` (short lived, default) or `"app"` (long lived)                                                                       |
| clientOptions.tokenPersistenceEnabled | optional parameter to persist the token on disk and reuse it across connections, defaults to `false`                                                                                 |
| clientOptions.tokenPersistencePath    | optional parameter to override the token persistence folder, defaults to `.loxone-ts-api` in the current working directory                                                           |
| clientOptions.mfaCodeProvider         | optional function supplying the Multi-Factor Authentication login code, see [Multi-Factor Authentication](README.md#multi-factor-authentication)                                     |
| clientOptions.preferLocalConnection   | optional parameter to switch to the Miniserver's local address after connecting remotely, see [Switching to the local address](#switching-to-the-local-address), defaults to `false` |
| clientOptions.commandTimeout          | optional time in milliseconds to wait for the response to a command before rejecting with `LoxoneTimeoutError`, defaults to `15000`                                                  |

Instantiating a `LoxoneClient` instance does not trigger any network communication.

To connect locally with TLS, pass the Loxone CloudDNS hostname of the local address, e.g. `https://192-168-1-47.{snr}.dyndns.loxonecloud.com:443`. If the hostname does not resolve, e.g. because the router's DNS rebind protection drops answers with private addresses, the client connects to the private IP address encoded in the hostname and still verifies the certificate against the hostname.

### Local connection

An IP address or hostname without a scheme is connected to via http, append the port if it is not 80, e.g. `192.168.1.47:8080`. To use https, pass a URL.

#### Switching to the local address

Set `clientOptions.preferLocalConnection` to have `connect()` switch to the Miniserver's local address when it connected remotely, e.g. via Remote Connect, CloudDNS or a public hostname. Commands, events and the token then go through the local network.

```ts
const client = new LoxoneClient('AA:BB:CC:DD:EE:FF', 'user', 'pass', { preferLocalConnection: true });
await client.connect();
```

After authenticating, `connect()`:

1. Checks whether the connection is remote. It is local when the Miniserver reports the client in its subnet (`local` in `jdev/cfg/apiKey`). Otherwise the address the client connected to decides: it is remote unless it is a private IP address (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7) or a loopback address. The IP address is taken from the URL, from a CloudDNS hostname such as `192-168-1-47.{snr}.dyndns.loxonecloud.com`, or from DNS for other hostnames. A hostname that does not resolve counts as remote. As the Miniserver also reports `local` as `false` for clients in another subnet, e.g. via VPN, a private address is never switched away from.
1. Downloads the structure file, available as `client.structureFile` afterwards, and reads the local address from `msInfo.localUrl`.
1. Opens a new connection to the local address and authenticates with the current token, without needing the password or a login code. A Gen.1 Miniserver is connected to via http. A Gen.2 Miniserver is connected to via https, using the CloudDNS hostname of the local IP address, which its certificate is valid for, and the port in `localUrl`. The connection has 5 seconds to open.
1. On success, closes the remote connection and continues on the local one. Otherwise stays on the remote connection.

The client stays in the `authenticated` state meanwhile and emits `ready` once done, the remote connection is closed without emitting `disconnected`. The local connection only uses the token: a rejected token keeps the remote connection, and the token is not discarded. A reconnect starts over from the configured address and switches again.

The outcome is logged:

| message                                                                     | level | meaning                                                                   |
| --------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------- |
| `Connection is already local, staying on {url}`                             | info  | the connection is local, nothing to do                                    |
| `No local address available, staying on {url}`                              | info  | the structure file has no `msInfo.localUrl`, or it is the current address |
| `Could not get the local address, staying on {url}: {reason}`               | warn  | the structure file could not be downloaded                                |
| `Switched to local connection {local} from {remote}`                        | info  | the client switched to the local address                                  |
| `Local connection to {local} not successful, staying on {remote}: {reason}` | warn  | the local address could not be connected to or authenticated with         |

Connecting to the local address can fail when the client is not in the Miniserver's network, a firewall blocks it, or, on a Gen.2 Miniserver, `msInfo.localUrl` contains an http port that does not serve https.

## Properties

| property        | description                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| state           | the `LoxoneClientState` of the client, e.g. `'ready'`                                                                                   |
| token           | the token in use, `undefined` before one is acquired                                                                                    |
| tokenValidUntil | the `Date` the token in use expires at, `undefined` before one is acquired                                                              |
| structureFile   | the `StructureFile` (`LoxAPP3.json`) downloaded by `getStructureFile()`. Assign a cached copy before `parseStructureFile()` to reuse it |
| controls        | the controls of the parsed structure, by UUID                                                                                           |
| states          | the states of the parsed structure, by UUID                                                                                             |
| rooms           | the rooms of the parsed structure, by UUID                                                                                              |
| options         | the client options with the defaults applied                                                                                            |

## `LoxoneClient.connect()`

Connects and authenticates, and resolves once the client is `ready`. Calling it while connecting returns the same pending result, calling it while `ready` resolves right away.

Every attempt runs in a new connection, which:

1. Resolves the address and checks the Loxone Miniserver generation and firmware version. Firmware older than 11.2 fails without retrying
1. Opens the WebSocket and exchanges the session key
1. Authenticates with the token: the one passed to `connect()`, else the one acquired by a previous attempt of this client, else the persisted one. A token rejected as invalid is discarded and a new one is acquired with the password on a new WebSocket, as the Miniserver closes the rejected one, a token requiring a password change fails without trying the password. A login code is asked for if Multi-Factor Authentication requires one, see the [README](README.md#multi-factor-authentication)
1. Switches to the local address if `clientOptions.preferLocalConnection` is set and the connection is remote, see [Switching to the local address](#switching-to-the-local-address)
1. Enables keepalive (unless disabled by `clientOptions.keepAliveEnabled`) and schedules the automatic token refresh

A failed attempt closes everything it opened. When the connection fails or drops later on, and `clientOptions.autoReconnectEnabled` is set (the default), a new attempt is made after a backoff, starting at about a second and doubling up to 30 seconds, reset once ready. The state is `reconnecting` meanwhile. Reconnecting reuses the token, so no login code is needed again.

### Parameters

```ts
async connect(options?: ConnectOptions): Promise<void>

interface ConnectOptions {
  token?: string;
  signal?: AbortSignal;
}
```

| parameter      | description                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| options.token  | a previously issued token to authenticate with. If omitted, the token of a previous connection or, with token persistence, the persisted token is used when valid |
| options.signal | cancels connecting. Only effective until the client is `ready`, use `disconnect()` afterwards                                                                     |

### Errors

Rejects, after setting the state to `error`, when retrying can't succeed. Nothing is retried until `connect()` is called again:

- `LoxoneAuthError` when the Miniserver rejects authentication with a kind other than `failed`, e.g. wrong credentials, also emitted via `authenticationFailed`
- `UnsupportedFirmwareError` when the firmware is older than 11.2

Other failures, e.g. an unreachable Miniserver, are retried until the client is ready. Without auto-reconnect, `connect()` rejects with the error of the first attempt instead.

Rejects with `LoxoneAbortError` when connecting is cancelled by `options.signal` or `disconnect()`, the state is `disconnected` then. Its `cause` is the abort reason.

## `LoxoneClient.disconnect()`

Disconnects the connection and cleans up internal states.

### Parameters

```ts
async disconnect(options?: DisconnectOptions): Promise<void>
```

Stops connecting or reconnecting, so a pending `connect()` rejects with `LoxoneAbortError`, kills the token if requested and closes the connection.

| parameter         | description                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| options.killToken | whether to kill (invalidate) the token and remove it from the token store. Defaults to `false` |

## `LoxoneClient.getStructureFile()`

Retrieves the Loxone structure file (`LoxAPP3.json`)

### Parameters

```ts
async getStructureFile(): Promise<StructureFile>
```

Only the fields used by the client are typed in `StructureFile`, the others are `unknown`.

## `LoxoneClient.parseStructureFile()`

Parses the Loxone structure file (`LoxAPP3.json`) into `rooms`, `controls` and `states`, downloading it first unless `structureFile` is set. Value and text events received afterwards carry their `State` in `event.state`. Each `State` also remembers the latest event received in `latestEvent` (unless disabled by `clientOptions.maintainLatestEvents`).

Controls can share a state UUID, e.g. the `min`, `max` and `step` of the dimmers of a `LightControllerV2`. `states` and `event.state` then hold the last of these states parsed, `latestEvent` is set on all of them, and `LoxoneStructure.statesWithUuid(uuid)` returns all of them.

### Parameters

```ts
async parseStructureFile(): Promise<void>
```

## `LoxoneClient.enableUpdates()`

Enables the streaming of binary event updates.

### Parameters

```ts
async enableUpdates(): Promise<void>
```

## `LoxoneClient.sendTextCommand()`

Sends a text command to the Miniserver and waits for the response until `clientOptions.commandTimeout`, unless overridden. Automatically applies Command Encryption as needed.

### Parameters

```ts
async sendTextCommand(command: string, timeoutOverride = clientOptions.commandTimeout): Promise<TextMessage>
```

| parameter       | description                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------- |
| command         | The Loxone command to execute                                                                      |
| timeoutOverride | optional time in milliseconds to wait for the response, defaults to `clientOptions.commandTimeout` |

### Returns

`TextMessage` object with the response to the command, or an exception.

## `LoxoneClient.sendFileCommand()`

Retrieves a file from the Miniserver and waits for the response until `clientOptions.commandTimeout`, unless overridden.

### Parameters

```ts
async sendFileCommand(filename: string, timeoutOverride = clientOptions.commandTimeout): Promise<FileMessage>
```

| parameter       | description                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------- |
| filename        | Filename of the file to be retrieved                                                               |
| timeoutOverride | optional time in milliseconds to wait for the response, defaults to `clientOptions.commandTimeout` |

### Returns

`FileMessage` object with the file contents. Rejects with `LoxoneFileError` when the Miniserver answers with text instead of the file, e.g. 400 for a missing file: see `error.filename` and `error.response`.

## `LoxoneClient.control()`

Executes a command on the Loxone control identified by its UUID, and waits for the response until `clientOptions.commandTimeout`, unless overridden. The command is a string or a `ControlCommand` created by `Control.command()`, see [Control commands](#control-commands).

See the Structure File document on the Loxone [API page](https://www.loxone.com/enen/kb/api/) for the commands of each control type.

### Parameters

```ts
async control(target: UUID | string, controlCommand: string | ControlCommand, timeoutOverride = clientOptions.commandTimeout): Promise<TextMessage>
```

| parameter       | description                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------- |
| target          | UUID of the Loxone control to operate, e.g. `control.uuidAction`                                   |
| controlCommand  | The command to send, e.g. `'on'`, or a `ControlCommand` created by `Control.command()`             |
| timeoutOverride | optional time in milliseconds to wait for the response, defaults to `clientOptions.commandTimeout` |

### Returns

Resolves with the original `TextMessage` when `response.code === 200` and
`response.value !== "0"`. This acknowledges the command response, not the resulting
device state; state feedback remains authoritative.

Rejects with the named export `LoxoneControlError` when:

- The API response code is not 200 (including 404 or a missing code).
- The API response code is 200 but the value is the string `"0"`, indicating unsuccessful
  command execution. Only the string `"0"` is treated as this failure marker.

The error message includes the control UUID, command, and response code.
`error.response` retains the original `TextMessage`, including its `code`, `value`,
`control`, and parsed response data. A 404 error also identifies the control as not found.
Failures are logged; commands are not retried or compensated.

Calls made before the client is ready reject with `LoxoneStateError`, unanswered commands
with `LoxoneTimeoutError`, see [Errors](#errors).

**Compatibility change in 2.1.0:** Non-200 responses and responses with `value: "0"` previously
only logged errors and resolved. Callers must now handle their rejected promises.
The successful return type remains `Promise<TextMessage>`.

```ts
import { LoxoneClient } from 'loxone-ts-api';
import { LoxoneControlError } from 'loxone-ts-api/errors';

try {
  await client.control('90f7abe3-8772-476d-b1dd-a5c1c4cf1ed9', 'on');
} catch (error) {
  if (error instanceof LoxoneControlError) {
    console.error(error.message, error.response.code, error.response.value);
  }
  throw error; // Propagate the failure to the caller.
}
```

## `LoxoneClient.find()`

```ts
async find(searchString: string): Promise<LoxoneFindResult>
// LoxoneFindResult is a named type export: { controls: Control[]; states: State[] }
```

Searches category names, room names, control names (including parent/subcontrol paths)
and state names using case-insensitive substring matching. Categories are resolved
from the structure file; subcontrols inherit their parent's category when absent.
A control matches its category, room or control path. A state matches those fields
of its control or its own state name. A state-name-only match does not add its control
to the controls array.

An empty string or `"*"` returns everything. Other strings are literal substrings,
not wildcard patterns or regular expressions. No matches returns empty arrays.
The returned arrays contain the original objects from the client's collections.

Use `describe()` to print the results.

The method reuses an already parsed structure or parses a previously loaded `structureFile`.
Otherwise it downloads and parses the structure, which requires a `ready` client: it
rejects with `LoxoneStateError` in any other state and never connects by itself.
Download and parsing failures are logged and reject the promise.

```ts
const client = new LoxoneClient(ip, user, pass);
await client.connect();
const { controls } = await client.find('kitchen'); // Downloads and parses the structure on the first call.
console.table(controls.map((control) => ({ uuid: control.uuid, ...client.describe(control) })));
```

## `LoxoneClient.describe()`

```ts
describe(control: Control): ControlDescription
// ControlDescription is a named type export: { category: string; room: string; control: string }
```

Returns the category and room names of a control of the parsed structure, and its path, e.g. `"Parent/Subcontrol"`.

## Control commands

Controls don't send commands themselves. `Control.command(command)` creates a `ControlCommand` holding a command of the
Loxone Structure File documentation, e.g. `'pulse'`, to be sent to the control with `client.control()`:

```ts
const control = client.controls.get(uuid);
await client.control(control.uuidAction, control.command('on'));
```

`ControlCommand.command` and `toCommandString()` return the command as appended to `jdev/sps/io/<uuid>/`.

## Errors

All errors thrown by the client extend `LoxoneError`, exported by `loxone-ts-api/errors`. Public methods reject with them as is,
other failures are rejected with an `Error` whose message describes the operation, e.g.
`"Could not enable updates: ..."`, and whose `cause` is the original failure.

| error                      | thrown when                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `LoxoneStateError`         | the client is not in a state the method can be called in, `error.state` holds the state     |
| `LoxoneAbortError`         | `connect()` is cancelled by its `signal` or `disconnect()`, `error.cause` is the reason     |
| `LoxoneTimeoutError`       | the Miniserver does not answer a command in time, see `error.command` and `error.timeoutMs` |
| `LoxoneControlError`       | `control()` is answered with a code other than 200 or the value `"0"`                       |
| `LoxoneFileError`          | `sendFileCommand()` is answered with text instead of the file, e.g. 400 for a missing file  |
| `LoxoneAuthError`          | the Miniserver rejects authentication, also emitted via `authenticationFailed`              |
| `UnsupportedFirmwareError` | the firmware of the Miniserver is older than 11.2                                           |

## `LoxoneClient.setLogLevel()`

Sets the log level. Defaults to `clientOptions.logLevel`, the level of `clientOptions.logger`, or `'info'`.

### Parameters

```ts
setLogLevel(level: LogLevel | LogLevelName): void
```

| parameter | description                                                                                   |
| --------- | --------------------------------------------------------------------------------------------- |
| level     | a `LogLevel` of the `node-ansi-logger` module, or its name, e.g. `'debug'` (case-insensitive) |

## `LoxoneClient.addUuidToWatchList()`

Adds UUIDs to the watch list. Value, text, day timer and weather events will only be emitted for these UUIDs. If the watchlist is empty, all events will be emitted.

### Parameters

```ts
addUuidToWatchList(uuid: string | string[]): void
```

| parameter | description                                             |
| --------- | ------------------------------------------------------- |
| uuid      | UUID string or array of strings to add to the watchlist |

## `LoxoneClient.removeUuidFromWatchList()`

Removes UUIDs from the watch list.

### Parameters

```ts
removeUuidFromWatchList(uuid: string | string[]): void
```

| parameter | description                                                  |
| --------- | ------------------------------------------------------------ |
| uuid      | UUID string or array of strings to remove from the watchlist |

## `LoxoneClient.checkToken()`

Checks whether the token is still valid.

### Parameters

```ts
async checkToken(token?: string): Promise<void>
```

| parameter | description                                                                   |
| --------- | ----------------------------------------------------------------------------- |
| token     | If supplied, checks the supplied token instead of the remembered (active) one |

## `LoxoneClient.refreshToken()`

Refreshes the active token. An expired token can't be refreshed and the call rejects; connect again to acquire a new one. Resolves with the new token. Fires `tokenChanged` with the new token, and persists it if token persistence is enabled.

### Parameters

```ts
async refreshToken(): Promise<string>
```
