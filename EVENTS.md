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
  header: (header: ParsedHeader) => void;
```

Fires when a header message is received.

```ts
  keepalive: (header: ParsedHeader) => void;
```

Fires when a keepalive message is received.

```ts
  textMessage: (text: TextMessage) => void;
```

Fires when a text message is received on the WebSocket channel.

```ts
  fileMessage: (file: FileMessage) => void;
```

Fires when a file message is received on the WebSocket channel.

```ts
  valueEvents: (eventTable: LoxoneValueEvent[]) => void;
  textEvents: (eventTable: LoxoneTextEvent[]) => void;
  dayTimerEvents: (eventTable: LoxoneDayTimerEvent[]) => void;
  weatherEvents: (eventTable: LoxoneWeatherEvent[]) => void;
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
  valueEvent: (event: LoxoneValueEvent) => void;
  textEvent: (event: LoxoneTextEvent) => void;
```

Fires when Loxone value or text update events are received. Events can be filtered using the watchlist functionality (`addUuidToWatchList()` and `removeUuidFromWatchList()`). If the watchlist contains any items, events `valueEvent` and `textEvent` events are only emitted for the UUIDs that are on the watchlist. If the watchlist is empty, events are emitted for all value and text updates.
