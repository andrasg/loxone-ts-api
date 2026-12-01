# API surface

## Imports

The package root exports everything below except the network adapters. The subpaths group the exports by area:

| Import from               | Exports                                                                                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loxone-ts-api`           | `LoxoneClient`, `LoxoneClientState`, client options and events types, MFA code providers, and the exports of `errors`, `events`, `structure` and `messages` |
| `loxone-ts-api/errors`    | `LoxoneError`, `LoxoneAuthError`, `LoxoneControlError`, `LoxoneStateError`, `LoxoneTimeoutError`, `UnsupportedFirmwareError`                                |
| `loxone-ts-api/events`    | `LoxoneEvent`, `LoxoneStateEvent`, `LoxoneValueEvent`, `LoxoneTextEvent`, `LoxoneDayTimerEvent`, `LoxoneWeatherEvent`, `formatEvent`                        |
| `loxone-ts-api/structure` | `LoxoneStructure`, `Control`, `SwitchControl`, `DimmerControl`, `ControlCommand`, `State`, `Room`, `Category`, and the structure file types                 |
| `loxone-ts-api/messages`  | `TextMessage`, `FileMessage`, `UUID`                                                                                                                        |
| `loxone-ts-api/network`   | `NetworkAdapter`, `NodeNetworkAdapter`, `RecordingNetworkAdapter`                                                                                           |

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
    +connect(existingToken)
    +disconnect(options)
    +enableUpdates()
    +control(uuid, command)
    +sendTextCommand(command)
    +sendFileCommand(filename)
    +find(searchString)
    +describe(control)
    +addUuidToWatchList(uuid)
    +removeUuidFromWatchList(uuid)
  }
  class Session {
    <<internal>>
    connect(url)
    authenticate(existingToken, otpCode)
    dispose(reason)
  }
  class Auth {
    <<internal>>
    authenticate(url, existingToken, otpCode)
    getUserKey()
  }
  class TokenHandler {
    <<internal>>
    token
    acquireToken(otpCode)
    refreshToken()
    authenticateWithToken(token)
    authenticateWithPersistedToken()
    killToken()
  }
  class TokenStore {
    <<internal>>
    load()
    save(token, validUntil)
    remove()
  }
  class WebSocketConnection {
    <<internal>>
    connect(url)
    close(reason)
    sendEncryptedTextCommand(command)
    enableKeepAlive()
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
  class SwitchControl {
    +active
    +on()
    +off()
  }
  class DimmerControl {
    +position
    +min
    +max
    +step
    +on()
    +off()
    +setPosition(position)
  }
  class State {
    +uuid
    +name
    +parentControl
    +latestEvent
  }
  class AutoReconnect {
    <<internal>>
  }
  class ClientStateMachine {
    <<internal>>
  }
  class MfaLoginFlow {
    <<internal>>
  }

  LoxoneClient *-- Session : new one per connect
  LoxoneClient *-- EventDispatcher
  LoxoneClient *-- LoxoneStructure
  LoxoneClient *-- AutoReconnect
  LoxoneClient *-- ClientStateMachine
  LoxoneClient *-- MfaLoginFlow
  Session *-- WebSocketConnection
  Session *-- Auth
  Auth *-- TokenHandler
  TokenHandler ..> WebSocketConnection : sends commands
  TokenHandler ..> TokenStore : if persistence is enabled
  WebSocketConnection *-- MessageDecoder
  WebSocketConnection *-- CommandChannel
  EventDispatcher ..> LoxoneStructure
  EventDispatcher ..> State : sets latestEvent
  LoxoneStructure *-- "*" Control
  Control *-- "*" State
  Control <|-- SwitchControl
  Control <|-- DimmerControl
  Control ..> ControlCommand : creates
  LoxoneClient ..> ControlCommand : sends via control()
```

Events flow from `WebSocketConnection` through `LoxoneClient` and `EventDispatcher` to the client's events. `MessageDecoder` resolves the `State` of each value and text event from `LoxoneStructure`.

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
    <<abstract, internal>>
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
  LoxoneError <|-- UnsupportedFirmwareError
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
| clientOptions.logLevel                | optional log level, defaults to the level of `clientOptions.logger`, or `LogLevel.INFO`                                                                                              |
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

After authenticating and enabling keepalive, `connect()`:

1. Checks whether the connection is remote. It is local when the Miniserver reports the client in its subnet (`local` in `jdev/cfg/apiKey`). Otherwise the address the client connected to decides: it is remote unless it is a private IP address (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7) or a loopback address. The IP address is taken from the URL, from a CloudDNS hostname such as `192-168-1-47.{snr}.dyndns.loxonecloud.com`, or from DNS for other hostnames. A hostname that does not resolve counts as remote. As the Miniserver also reports `local` as `false` for clients in another subnet, e.g. via VPN, a private address is never switched away from.
1. Downloads the structure file, available as `client.structureFile` afterwards, and reads the local address from `msInfo.localUrl`.
1. Opens a new connection to the local address and authenticates with the current token, without needing the password or a login code. A Gen.1 Miniserver is connected to via http. A Gen.2 Miniserver is connected to via https, using the CloudDNS hostname of the local IP address, which its certificate is valid for, and the port in `localUrl`. The connection has 5 seconds to open.
1. On success, closes the remote connection and continues on the local one. Otherwise stays on the remote connection.

The client stays in the `authenticated` state meanwhile and emits `ready` once done, the remote connection is closed without emitting `disconnected`. A reconnect starts over from the configured address and switches again.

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

Initiates the connection to the Loxone Miniserver, negotiates session keys and encryption parameters, as well as attempts token authentication.

Goes through the following sequence

1. Wire up events so LoxoneClient starts emitting connection and Loxone related events
1. Checks the Loxone Miniserver generation and firmware version. Firmware older than 11.2 sets the state to `error` and rejects without reconnecting automatically
1. Connects the WebSocket connection
1. Performs key exchange and authentication, and schedules automatic token refresh
1. Enables keepalive (unless disabled by `clientOptions.keepAliveEnabled`)
1. Switches to the local address if `clientOptions.preferLocalConnection` is set and the connection is remote, see [Switching to the local address](#switching-to-the-local-address)

### Parameters

```ts
async connect(existingToken?: string): Promise<void>
```

| parameter     | description                                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| existingToken | if supplied, uses the supplied token instead of acquiring a new one. If omitted and token persistence is enabled, the persisted token is used when valid |

### Errors

Rejects, after setting the state to `error`, when retrying can't succeed, auto-reconnect is paused then:

- `LoxoneAuthError` when the Miniserver rejects authentication with a kind other than `failed`, e.g. wrong credentials, also emitted via `authenticationFailed`
- `UnsupportedFirmwareError` when the firmware is older than 11.2

Other failures, e.g. an unreachable Miniserver, set the state to `error` and resolve. They are retried in the background when auto-reconnect is enabled, follow `stateChanged` or the `ready` event.

## `LoxoneClient.disconnect()`

Disconnects the connection and cleans up internal states.

### Parameters

```ts
async disconnect(options?: { killToken?: boolean })
```

| parameter         | description                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| options.killToken | whether to kill (invalidate) the token and remove it from the token store. Defaults to `false` when token persistence is enabled, `true` otherwise |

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

`FileMessage` object with the file contents, or an exception.

## `LoxoneClient.control()`

Executes a command created by a control, e.g. `SwitchControl.on()`, or a command on a Loxone control identified by its UUID, and waits for the response until `clientOptions.commandTimeout`, unless overridden.

See the Loxone [structure file](https://www.loxone.com/wp-content/uploads/datasheets/StructureFile.pdf) for documentation on possible commands.

### Parameters

```ts
async control(command: ControlCommand, timeoutOverride = clientOptions.commandTimeout): Promise<TextMessage>
async control(uuid: UUID | string, command: string, timeoutOverride = clientOptions.commandTimeout): Promise<TextMessage>
```

| parameter       | description                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------- |
| command         | A `ControlCommand` created by a control, see [Typed controls](#typed-controls)                     |
| uuid            | UUID of the Loxone control to operate                                                              |
| command         | The command to send                                                                                |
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

**Compatibility change:** Non-200 responses and responses with `value: "0"` previously
only logged errors and resolved. Callers must now handle their rejected promises.
The successful return type remains `Promise<TextMessage>`.

```ts
import { LoxoneClient, LoxoneControlError } from 'loxone-ts-api';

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

## Typed controls

Parsing the structure creates a subclass of `Control` for the control types below, with getters for their states and
methods for their commands. Controls of other types are plain `Control`s. Narrow a control with `instanceof`:

```ts
import { SwitchControl } from 'loxone-ts-api/structure';

const control = client.controls.get(uuid);
if (control instanceof SwitchControl && !control.active) await client.control(control.on());
```

Controls don't send commands themselves. Their command methods return a `ControlCommand` holding the `uuidAction` of
the control and the command, to be sent with `client.control()`. Every control has
`command(command)` to create any command of the Loxone Structure File documentation, e.g. `control.command('pulse')`.

State getters read the latest event of the state, so they are `undefined` until the first event arrives after
`enableUpdates()`, and always `undefined` if `clientOptions.maintainLatestEvents` is disabled.

| class           | type     | states                                                  | commands                                                                                                                         |
| --------------- | -------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `SwitchControl` | `Switch` | `active: boolean \| undefined`, on if not 0             | `on()` activates the switch, `off()` deactivates it                                                                              |
| `DimmerControl` | `Dimmer` | `position`, `min`, `max`, `step`: `number \| undefined` | `on()` restores the last position, `off()` sets 0, `setPosition(position)` sets it, limited to `min` and `max` by the Miniserver |

`Switch` covers virtual input switches, push button blocks and the switched light circuits of a `LightControllerV2`.
`Dimmer` covers dimmer blocks, and the dimmed light circuits and master brightness of a `LightControllerV2`.
`setPosition()` throws `RangeError` for `NaN` and infinite positions.

## Errors

All errors thrown by the client extend the named export `LoxoneError`. Public methods reject with them as is,
other failures are rejected with an `Error` whose message describes the operation, e.g.
`"Could not enable updates: ..."`, and whose `cause` is the original failure.

| error                      | thrown when                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `LoxoneStateError`         | the client is not in a state the method can be called in, `error.state` holds the state     |
| `LoxoneTimeoutError`       | the Miniserver does not answer a command in time, see `error.command` and `error.timeoutMs` |
| `LoxoneControlError`       | `control()` is answered with a code other than 200 or the value `"0"`                       |
| `LoxoneAuthError`          | the Miniserver rejects authentication, also emitted via `authenticationFailed`              |
| `UnsupportedFirmwareError` | the firmware of the Miniserver is older than 11.2                                           |

## `LoxoneClient.setLogLevel()`

Sets the log level. Defaults to `clientOptions.logLevel`, the level of `clientOptions.logger`, or `LogLevel.INFO`.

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

Refreshes the active token if it is still valid. If not, attempts to acquire a new one.

### Parameters

```ts
async refreshToken(): Promise<void>
```
