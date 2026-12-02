# Events

The `LoxoneClient` emits the following events:

```ts
  connected: () => void;
```

Fires once per connection attempt, when its WebSocket is open.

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

Fires when the connection the client uses drops or is closed by `disconnect()`. Connections that fail while connecting, and the remote connection replaced by the local one (see `preferLocalConnection`), close without it.

```ts
  authenticationFailed: (err: LoxoneAuthError) => void;
```

Fires when the Miniserver rejects authentication. See [Authentication errors](README.md#authentication-errors).

```ts
  tokenExpiring: (expiresAt: Date) => void;
  tokenExpired: (expiredAt: Date) => void;
```

`tokenExpiring` fires only for a token passed to `connect({ token })`, which the client does not refresh automatically. It fires when the client would refresh it: 2 hours before it expires, or halfway through its remaining validity if that is shorter. Renew it with `refreshToken()` or reconnect with a new one; explicit refresh preserves caller ownership, so later refresh remains manual. `tokenExpired` fires when any current token expires.

```ts
  textMessage: (message: TextMessage) => void;
  fileMessage: (message: FileMessage) => void;
```

Fires for text and file messages from the Miniserver that are not the response to a command sent by the client.

```ts
  stateChanged: (newState: LoxoneClientState) => void;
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

Each attempt goes `connecting` (or `reconnecting` when retrying), `connected`, `authenticating`, then `authenticated` and `ready`. With Multi-Factor Authentication it goes from `authenticating` to `waitingForMfaCode` and back to `authenticating` for every login code. An attempt that fails goes to `reconnecting` when it is retried, otherwise to `error`. Cancelling goes to `disconnected`, `disconnect()` through `disconnecting`. Any other transition is a bug and throws `LoxoneStateError`.

```ts
  valueEvent: (event: LoxoneValueEvent) => void;
  textEvent: (event: LoxoneTextEvent) => void;
  dayTimerEvent: (event: LoxoneDayTimerEvent) => void;
  weatherEvent: (event: LoxoneWeatherEvent) => void;
```

Fires for each update event received after `enableUpdates()`, one event per updated state. Value and text events carry the `State` they belong to in `event.state` once the structure is parsed, see `parseStructureFile()`.

Events can be filtered using the watchlist (`addUuidToWatchList()` and `removeUuidFromWatchList()`). If the watchlist contains any UUIDs, all four events are only emitted for those UUIDs. If the watchlist is empty, they are emitted for all updates.
