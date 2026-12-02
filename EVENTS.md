# Events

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
  authenticationFailed: (err: LoxoneAuthError) => void;
```

Fires when the Miniserver rejects authentication. See [Authentication errors](README.md#authentication-errors).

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

```ts
  valueEvent: (event: LoxoneValueEvent) => void;
  textEvent: (event: LoxoneTextEvent) => void;
  dayTimerEvent: (event: LoxoneDayTimerEvent) => void;
  weatherEvent: (event: LoxoneWeatherEvent) => void;
```

Fires for each update event received after `enableUpdates()`, one event per updated state. Value and text events carry the `State` they belong to in `event.state` once the structure is parsed, see `parseStructureFile()`.

Events can be filtered using the watchlist (`addUuidToWatchList()` and `removeUuidFromWatchList()`). If the watchlist contains any UUIDs, all four events are only emitted for those UUIDs. If the watchlist is empty, they are emitted for all updates.
