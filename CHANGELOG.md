# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Removing a pipe could leave a bus active with no listeners.** When `unpipe`, `clear` or `destroy` removes
  an edge, the bus that piped through it and every bus upstream of that now receive `willIdle` (if they had not
  already) and `idle`, if it is left with no listeners.
- **`willIdle` and `idle` could fire while listeners remained.** When a listener was reachable through two
  pipes, or the same function was subscribed on two downstream buses, removing one of them looked like removing
  the last listener: the upstream bus received `willIdle`, and after `unpipe` could go `idle` while still
  heard. Removing a listener that two routes led to also sent `willIdle` once per route. On `unpipe`, `idle` now
  fires after the edge is gone.

## [3.3.0]

### Added

- **`options.leakDetection`** — Groups memory-leak detection settings: `thresholds`, and `cadence`
  (`'boundary'`, the default, or `'every'`), which replaces the `verbose` boolean. Set it to `false` to turn
  detection off for a bus; a later `Bus.configure` with a `leakDetection` object, `thresholds`, or `verbose`
  turns it back on with the bus's earlier settings. Leak messages still go through `logger`.
- **`leakDetection.downstreamPipes`** (default `false`) — Counts edges to buses this bus pipes into, which
  previously went uncounted even though each edge retains the downstream bus and its listeners. Edges get
  their own count, logged as `"downstream pipes"` and separate from `tap` handlers and other listeners. `true`
  checks it against `leakDetection.thresholds`; `{thresholds}` checks it against its own thresholds, with
  unset keys falling back to `leakDetection.thresholds`. Incognito edges count. Listeners on a downstream bus
  still never count toward the upstream's thresholds.

  **Upcoming breaking change:** the next major version will default `downstreamPipes` to `true`, so pipe
  edges are counted against the default thresholds (`info: 100`, `warn: 500`). Buses that legitimately pipe
  into many buses should set `downstreamPipes: {thresholds}` to fit their fan-out, or
  `downstreamPipes: false` to keep today's behavior.

### Deprecated

- **`options.thresholds` and `options.verbose`** — Use `leakDetection.thresholds` and `leakDetection.cadence`
  (`verbose: true` is `cadence: 'every'`). Both, and the `Bus.defaultThresholds` and `Bus.verbose` setters,
  work as before, including turning detection back on after `leakDetection: false`. `leakDetection` wins
  when both are set in the same call.

## [3.2.0]

### Added

- **`options.suppressDefaultUnhandledErrorLogging`** (default `true`) — A listener or lifecycle
  hook that throws or rejects is reported to the bus's `error` hooks, and silently dropped when
  there are none. Set this to `false` to log the error through `logger` at `error` instead, as
  `StrongbusLogCode.UnhandledError` (`1018`), with the event and the error on `context`. This
  matches how Node's `EventEmitter` treats an unhandled `'error'` event, and lets an application
  log handler errors without an `error` hook on every bus. Registering an `error` hook takes over
  reporting and stops the log; unsubscribing the last one brings it back. Can be set per bus or
  for every bus with `Bus.configure`.

  **Upcoming breaking change:** the next major version will log by default, by removing this
  option or defaulting it to `false`. Applications that rely on handler errors being swallowed
  should hook `error` with a handler that ignores them.

### Changed

- **Upstreams hear about a downstream's listener changes after the downstream's own hooks** — A
  piped bus notifies each upstream when its listeners change, driving the upstream's `active` state
  and lifecycle hooks (`willAddListener`, `didAddListener`, `willRemoveListener`,
  `didRemoveListener`). The downstream now forwards this notice directly after all its own hooks
  run, rather than using a hook registered during `pipe()`. Downstream hooks registered after
  `pipe()` now run before the upstream is notified, instead of after.
- **Less memory per pipe** — A non-incognito `pipe()` no longer registers four lifecycle hooks on
  the downstream bus. Under esbuild with `keepNames`, two piped buses hold about 20% less
  memory, and three chained buses about 24% less.
- **Less memory per bus for the internal methods it uses** — The classes a `Bus` delegates to no
  longer use `@autobind`, so a bus no longer keeps a bound copy of each internal method it calls.
  `Bus` and `Scanner` still autobind because callers destructure their methods. Unbundled, a bus
  with three subscriptions holds about 20% less memory.
- **Subscription closures are anonymous** — Under esbuild with `keepNames`, closures for
  subscriptions, `once`, or `any` events previously carried a redefined `name`. They are now
  created without a name, appearing as anonymous functions in stack traces and profiles. A bus
  with two `on`s and an `any` over two events holds about 11% less memory.
- **Less memory per subscription** — A bus previously tracked subscriptions across multiple maps per
  kind, handler, and event, allocating around ten `Map`s and `Set`s for a few listeners. It now
  stores one registration per distinct kind, handler, and event, and frees incognito bookkeeping
  when the last incognito subscription is removed. Duplicate subscription behavior is unchanged.
  Under esbuild with `keepNames`, an empty bus holds about 25% less memory, and a bus with two
  `on`s and an `any` over two events about 24% less.
- **Collections are allocated on first use** — A new bus previously created seven `Map`s and
  `Set`s, plus a `ScannerPools`, for the pipe graph, lifecycle hooks, in-flight `next` / `scan`
  promises, and subscriptions, even if unused. These now start as shared empty collections and
  are replaced on first write, deferring the cost until the feature is used. Under esbuild with
  `keepNames`, an empty bus holds about 45% less memory, and two piped buses about 22% less.
- **A lone lifecycle hook is stored without a `Set`** — Hooking a lifecycle event previously
  allocated a `Set`, even though most buses hook each event at most once. A single handler is
  now stored directly, and a `Set` is only created for a second, different handler. On Node 24,
  hooks hold about 53% less memory on a bus with one `error` hook, and about 82% less on a bus
  with four hooks.
- **`any`, `tap`, `pipe`, and `unpipe` are prototype methods** — These were previously instance
  fields, allocating four closures per bus at construction. They are now methods on
  `Bus.prototype`, bound on first read like other `Bus` methods so destructuring still works.
  They are no longer own enumerable properties, meaning `Object.keys(bus)` and `{...bus}` omit
  them, matching `on` and `emit`. Their types are unchanged.

### Fixed

- **Async lifecycle hook rejections reach `error` hooks as an `Error`** — When a lifecycle hook
  returned a promise that rejected, `error` hooks received the raw rejection value. It is now
  normalized to an `Error`, as it already was for synchronous throws and for listeners.

## [3.1.0]

### Added

- **`destroy(reason?)`** and **`destroyed`** — `destroy` accepts an optional reason, kept from the
  first call. `Bus#destroyed` becomes `true` once teardown completes (still `false` inside
  `willDestroy` hooks). It is optional on `IntrospectionSurface` for now, so hand-rolled
  implementations need not add it.
- **`clear(options?)`** — on `Bus` and `ControlSurface`. Resets a bus without destroying it:
  lifecycle hooks stay registered and see the removals, and `destroyed` stays `false`. Takes
  `IntrospectionOptions`, defaulting to `scope: ListenerScope.ANY` and `includeIncognito: true`.
  `OWN` cancels pending `next` / `scan` promises and releases this bus's subscribers;
  `DOWNSTREAM` severs edges to buses it pipes into; `ANY` does both and also detaches from
  upstreams. `includeIncognito: false` leaves incognito subscriptions, promises, and edges in
  place. Under `onUseAfterDestroy`, `clear()` on a destroyed bus is a silent no-op. Hand-rolled
  `ControlSurface` implementations must add it.
- **`options.onUseAfterDestroy`** (default `false`) — `false` | `'debug'` | `'info'` | `'warn'` |
  `'error'` | `'throw'`. When set, calling any `MonitoringSurface` or `SubscriptionSurface` method
  on a destroyed bus throws, or logs `StrongbusLogCode.UseAfterDestroy` (`1016`) at that level,
  naming the method and the destroy reason. Thrown errors carry the same `code`; `next` / `scan`
  reject with that error instead of throwing synchronously. When not throwing, the call is skipped
  and returns an inert stub: a no-op `Subscription` from subscribe/hook methods, the downstream
  from `pipe`, and a never-settling `CancelablePromise` from `next` / `scan`. `emit` and `destroy`
  (`ControlSurface` / `EmittingSurface`) become silent no-ops under any setting other than
  `false`; `emit` returns `false`. Introspection is unaffected. Piping a live bus into a destroyed one is reported
  under the destroyed bus's setting and creates no edge. See [Teardown](./README.md#teardown).

### Removed

- **Runtime `Scanner` export** — `Scanner` is now exported as a type only (`Scanner.Evaluator`,
  `Scanner.Resolver`, and friends still work in type positions). Use `bus.scan(...)` instead of
  constructing a `Scanner`.

### Fixed

- **Upstreams of a destroyed bus** — `destroy()` released only the bus's own downstream edges.
  An upstream that piped into a destroyed bus kept forwarding events to it, but `destroy()` had
  cleared the hooks that report the bus's listener changes upstream. Listeners added afterwards
  received events without updating the upstream's `active` state or lifecycle hooks, and its
  listener counts went stale until something else refreshed them. `destroy()` now detaches the
  bus from every upstream, so upstreams stop forwarding to it.
- **Calls made during `destroy()`** — `destroy()` released subscribers before firing
  `willDestroy`, so a hook (or any lifecycle hook fired by the teardown) that subscribed or
  called `next` / `scan` left listeners behind on the destroyed bus, and those promises never
  settled. A hook that called `destroy()` re-entered teardown and recursed. While teardown
  runs, `destroy` and `clear` are now ignored, and `MonitoringSurface` / `SubscriptionSurface`
  methods are skipped under any `onUseAfterDestroy` setting, logging
  `StrongbusLogCode.UseDuringDestroy` (`1015`) at `debug`. They return the same inert stubs,
  except that `next` / `scan` return an already-canceled promise. `emit` still runs.

## [3.0.1]

### Changed

- **Registering, removing, and emitting scale linearly with handler count** — Adding or removing
  a handler used to rebuild cached listener maps to drive the `active` / `idle` lifecycle, making
  these operations quadratic. Listener counts are now tracked incrementally. At 16,000 handlers,
  removing handlers on distinct events dropped from 28.6 s to 25 ms, adding handlers to one event
  from 2.8 s to 10 ms, and 20 emits to one event from 30.5 s to 21 ms.
- **Removing listeners behind a pipe is linear** — Upstream buses previously rebuilt combined
  listener maps to check if they went idle when a downstream listener was removed. They now query
  downstream buses directly. With 4,000 listeners one pipe hop away, removing them dropped from
  900 ms to 23 ms.
- **Lower memory per registration and per bus** — Registrations no longer allocate multiple
  closures, introspection views build on first use, and a bus's internal collaborators share one
  host object instead of per-bus arrow functions. Under esbuild with `keepNames`, a registration
  dropped from 2.74 KB to 1.45 KB, and an empty `Bus` dropped from 7,715 bytes to 5,081 bytes
  (5,923 without `keepNames`).

### Fixed

- **Own-scope introspection reported downstream handlers** — After reading a bus's combined
  listener view, its own-scope views (`ListenerScope.OWN`) wrongly included handlers from
  downstream buses, which could prevent a `willIdle` hook from firing. The combined view no longer
  writes to the own-listener cache.
- **Stale listener counts on upstream buses** — Upstream buses reported outdated counts after an
  incognito listener was added or removed downstream, after anything changed behind an incognito
  edge, or after an edge more than one hop away was added or removed. For example, if `a` piped to
  `b`, and `b` piped to then unpiped from `c`, `a` still counted `c`'s listeners. Changing a bus's
  listeners or downstream edges now invalidates the cached counts of every upstream bus.
- **Cyclic pipes overflowed the stack** — `pipe` allowed cycles like `a.pipe(b)` followed by
  `b.pipe(a)`, causing `getListenerCount`, `hasListeners`, and `emit` (with filtered edges) to
  throw a `RangeError`. `pipe` now rejects edges that close a cycle, including incognito and
  filtered edges. It returns the passed bus and logs a warning with the new
  `StrongbusLogCode.CyclicPipe` (`1017`). See
  [docs/pipe_limitations.md](./docs/pipe_limitations.md#cycles-are-refused).

## [3.0.0]

v3 tightens the subscription API around a smaller, more explicit set of methods
and makes `next` and `scan` easier to type. The behavioral core (emitting,
piping, scanning, memory-leak detection) is largely unchanged; lifecycle hook
ordering and downstream piping behavior are tightened (see **Fixed** and **Changed**
below).

See the [Migration guide](#migrating-from-v2-to-v3) for step-by-step changes.

### Added

- **Surface brand helpers** — each surface (`SubscriptionSurface`, `MonitoringSurface`,
  `ControlSurface`, `EmittingSurface`, `IntrospectionSurface`) is now a callable + namespace with
  `BRAND` / `Branded`. Domain objects brand only the surfaces they expose
  (`obj[SubscriptionSurface.BRAND] = bus`); consumers unwrap with
  `SubscriptionSurface(obj).on(...)` instead of flattened method aliases.
- **`EmittingSurface<TEventMap>`** — `emit` only. Use when a dependency may raise
  events but must not destroy the bus. `ControlSurface` extends it with `destroy`.
- **`duplicateSubscriptionStrategy`** — bus option controlling duplicate listenable+handler
  registrations along four axes (`observability`, `invocation`, `disposal`, `logLevel`), each
  `collapse` | `stack` except `logLevel` (`never` | `debug` | `info` | `warn` | `error`).
  Defaults are all `collapse` with `logLevel: 'warn'` (warns on duplicates; emit/count still
  collapsed). Applies fully to `on`, `any`, and `tap`. `once` honors observability,
  invocation, and logLevel with kind-isolated disposal (`off` / disposing `on` never clears
  `once` for the same handler, and vice versa). Named presets:
  `DuplicateSubscriptionStrategy.EventEmitter`, `.EventTarget`, `.SharedHandler`.
  **`Logger.debug` is now required** on custom loggers (used when
  `duplicateSubscriptionStrategy.logLevel` is `'debug'`).
- **`once(event, handler)`** — subscribe to a single event and automatically
  unsubscribe after the first emission.
- **`off(event, handler)`** — remove a handler previously registered with `on` by
  the same function reference. Returns `void` (not the bus). Prefer the
  `Subscription` from `on` when available; `off` does not remove wrappers from
  `once`, `any`, or `tap`.
- **`SubscribeOptions` / `{incognito: true}`** — optional trailing options on
  `on`, `once`, `any`, `tap`, `pipe(bus)`, `next`, and `scan`. An
  incognito registration still receives or forwards events but does not count
  toward this bus's monitoring (`active` / `idle`, `monitor`, listener lifecycle
  hooks, or default introspection). `pipe(bus, {incognito: true})` forwards
  events without coupling the target's listener tree into the source's
  monitoring (the target's own monitoring is unchanged). Duplicate `on` with the
  same handler under default `duplicateSubscriptionStrategy` keeps the first
  registration's mode. Memory-leak logger thresholds
  still count own incognito handlers. `ScanOptions` extends `SubscribeOptions`;
  pooled scans never share a scanner across different `incognito` modes. See
  [Incognito subscriptions](./README.md#incognito-subscriptions).
- **`tap(handler)`** — observe every raised event as a correlated `{event, payload}`
  message without creating a graph edge. Replaces the old `pipe(sink)` observer role
  (and removes `forward`). Discriminating on `message.event` correlatively narrows
  `message.payload`. `TapHandler` / `PipedMessage` are the exported types.
  Duplicate `tap` follows `duplicateSubscriptionStrategy`.

  ```ts
  bus.tap((piped) => {
    if (piped.event === 'foo') {
      piped.payload.toUpperCase();
    }
  });
  ```

- **`pipe(predicate).pipe(dest)`** — call-site filter for multi-hop relay. Unfiltered
  outbound edges from a bus that already has inbound pipes warn once per unique unsound path and
  block passthrough; local raises still deliver. See [docs/pipe_limitations.md](./docs/pipe_limitations.md).
- **`ASSUMED_SOUND_EDGE`** — exported `() => true` pipe predicate for
  `bus.pipe(ASSUMED_SOUND_EDGE).pipe(dest)`, signaling that the author of the calling code trusts the multi-hop path is sound.
- **`EventSink<TEventMap>`** handler type — the `(event, payload)` handler shape
  used by `any`.
- **`StrongbusLogRecord`** / **`StrongbusLogCode`** — Strongbus-authored log lines
  are `{code, message, context?}` records with stable numeric codes. Custom
  `options.logger` implementations receive `level(record)` and can discriminate on
  `record.code`; structured extras (e.g. error-handler failure details) live on
  optional `record.context`. Both are exported from the package root. See
  **Changed** / migration for the `Logger` method signature break.
- **`ControlSurface<TEventMap>`** — `emit` and `destroy` (extends `EmittingSurface`).
- **`EmittingSurface<TEventMap>`** — `emit` only.
- **`SubscriptionSurface<TEventMap>`** — subscribe, await, scan, and pipe (`on`, `once`, `off`, `any`,
  `next`, `scan`, `tap`, `pipe`, `unpipe`), including optional `SubscribeOptions` on subscribe/pipe/await
  methods. Use when a component should listen but must not raise events.
- **`IntrospectionSurface<TEventMap>`** — scoped listener introspection (`hasListeners`, `getListenerCount`, `getListeners`, `getEventCount`, `hasListenersFor`, `getListenerCountFor`, `getListenersFor`, `forEach`).
- **`MonitoringSurface<TEventMap>`** — lifecycle observation (`monitor`, `hook`, `active`).
- **`ListenerScope`** — selects own, downstream (piped bus), or combined (`ANY`)
  handlers for listener introspection. `ANY` is equivalent to
  `ListenerScope.OWN | ListenerScope.DOWNSTREAM`. `DOWNSTREAM` covers listeners on
  buses attached with `pipe(bus)` only, not `tap` handlers.
- **`IntrospectionOptions`** — `{scope?: ListenerScope; includeIncognito?: boolean}`
  accepted by the listener-introspection methods. `includeIncognito` defaults to
  `false` (incognito own handlers and incognito-piped trees are omitted).
  Lifecycle / `active` / `monitor` never consult this flag. Exported from the
  package root along with **`SubscribeOptions`**.
- **`Bus.configure(options)`** — merge partial `Options` (except `name`) onto static defaults for
  all subsequently constructed instances. Nested `thresholds` are merged recursively. Use the
  constructor for per-instance `name`.
- **`Merge<Base, Ext>`** — a flattening event-map merge (overlapping keys take
  `Base`) for composing event maps. Unlike `Base & Ext`, `Merge` keeps indexed
  access concrete, so a generic base class (`new Bus<Merge<Fixed, TGeneric>>()`)
  can `emit` its fixed events with literal payloads without casting to `any`.
  See [Composing event maps](./README.md#composing-event-maps).
- **`options.coalesceDownstreamLifecycleEvents`** (default `true`) — when `true`, a
  source bus emits at most one `willAddListener` / `didAddListener` (and matching
  remove hooks) per event key per downstream lifecycle episode during `pipe()` /
  `unpipe()` reconcile when the downstream bus already has listeners, instead of once
  per downstream handler. Listener counts and introspection are unchanged; only hook
  emissions are coalesced for that reconcile. Incremental downstream listener changes
  after the link is established still emit hooks per listener. Set to `false` for one
  hook pair per listener during reconcile (see [Lifecycle hook ordering](./README.md#lifecycle-hook-ordering)).

### Changed

- **`Logger` method arguments are `StrongbusLogRecord`** — each of `info` /
  `warn` / `error` / `debug` is now `(record: StrongbusLogRecord) => void`, not
  `(...args: any[]) => void`. Strongbus always invokes `level(record)` with a
  single `{code, message, context?}` value. Custom loggers that forwarded rest
  args to `console` or another sink must unpack `record.message` /
  `record.context` (or handle `record` as a unit). **`debug` is required**
  (invoked when `options.duplicateSubscriptionStrategy.logLevel` is `'debug'`). Passing
  bare `console` as `options.logger` is no longer appropriate — omit `logger` to use
  the built-in console adapter, or pass your own record-shaped `Logger`.
- **Listener introspection** — scoped methods on `Bus` / `IntrospectionSurface`:
  `hasListeners`, `getListenerCount`, `getListeners`, `getEventCount`,
  `hasListenersFor`, `getListenerCountFor`, `getListenersFor`, and `forEach`
  (event-first callback). Each takes optional `IntrospectionOptions`
  (`scope` and/or `includeIncognito`); `scope` defaults to `ListenerScope.ANY`
  and `includeIncognito` defaults to `false`. `getListenersFor` returns an empty
  set when none are registered. `forEach` callback event keys are compile-time
  narrowed only; at runtime all registered keys are visited.

- **`on(event, handler)` is reference-idempotent** with default `options.duplicateSubscriptionStrategy` — a second `on` with the same
  event and handler returns the existing `Subscription` (one emit invocation, one
  remove lifecycle).
- **`emit(event, payload)` takes a single correlated payload** instead of a
  rest-spread (`emit(event, ...payload)`). The payload type is now `TEventMap[T]`
  directly, so a call type-checks even when the event map is a generic type
  parameter (e.g. `new Bus<TEvents>()` inside a generic base class) — previously
  the rest tuple `EventPayload<TEventMap, T>` failed to resolve against an
  abstract map. Payload is required for non-void events; void events may still be
  emitted as `emit(event)` or `emit(event, null)`. Anything the type system
  already accepted keeps working; only genuine multi-arg spreads (which were never
  typeable) are gone. Generic-key forwarding (`emit<K extends keyof M>(event: K, payload: M[K])`)
  works over concrete maps. `ControlSurface.emit` adopts the same correlated shape. A
  correlated-tuple overload remains for call sites that discriminated on `event` first.
  Observers use `tap` and receive `{event, payload}` as one value; graph edges use `pipe(bus)` rather
  than splitting the pair.
- **`options.onUnhandledEvent`** replaces **`allowUnhandledEvents`** — `'ignore'` (default),
  `'throw'`, or a `(event, payload) => void` callback. Subclassing `handleUnexpectedEvent` is
  no longer the customization path; pass a callback (or `'throw'`) instead.
  `Bus.defaultAllowUnhandledEvents = false` still maps to `configure({onUnhandledEvent: 'throw'})`.
- **`PipePayloadOverlap` uses tuple equality (`[A] extends [B]`)** so narrow-to-wide
  `pipe`/`forward` targets type-check when the source map is an open generic and
  the downstream map is a concrete superset (e.g. `_incomingPushBus.pipe(_bus)`).
  Shared keys also allow a one-way widen within the same primitive family
  (`string` / `boolean` / `number`, including literal unions such as
  `'a'|'b' → string` or `1|2 → number`); object and other structured payloads
  still require an exact match. The unsafe reverse (`string → 'a'|'b'`) remains
  a type error.

- **`pipe(bus)` returns the concrete downstream type** (`TDownstream`), preserving
  subclasses for chaining (e.g. `head.pipe(mid).pipe(tail)`).
- **`on(event, handler)` only accepts a single event key.** It no longer
  forwards arrays to `any` or `'*'` to `proxy`.
- **`next(...)` resolves with `{event, payload}`** instead of the bare payload
  (single event) or `undefined` (array/wildcard). Wildcard (`'*'`) triggers are
  not accepted; use `scan` with `trigger: '*'` when you need any-event listening
  with evaluator-side discrimination (see migration guide).
- **`scan<T>(...)`** — the type parameter is now the resolved value type rather
  than the evaluator type. Inference from a typed `evaluator` is unchanged.
- **Public handler types reduced** to `EventHandler` and `EventSink`.
- **`generateSubscription` is renamed to `subscriptionWrapper`** (exported from
  the package root).
- **Lifecycle hook ordering** — transition-centric bracketing on every bus. See
  [Lifecycle hook ordering](./README.md#lifecycle-hook-ordering) in the README.
- **`options.verbose` default is now `false`** — memory-leak threshold messages log at
  boundaries and multiples only. v2 defaulted to `true` (every listener above a
  threshold). Set `verbose: true` in constructor or globally with `Bus.configure({verbose: true}` to restore v2-style logging.

### Deprecated

- **`SingleEventHandler`** — deprecated alias for **`EventHandler`**.
- **`Bus.defaultAllowUnhandledEvents`**, **`Bus.defaultThresholds`**, **`Bus.defaultLogger`**,
  and **`Bus.verbose`** static setters — use **`Bus.configure()`** instead.

### Removed

- **`options.allowUnhandledEvents`** — use **`options.onUnhandledEvent`** (`'ignore'` |
  `'throw'` | callback).
- **`Bus#handleUnexpectedEvent`** — override path removed; use `onUnhandledEvent: 'throw'` or
  a callback.
- **`proxy(handler)` and `every(handler)`** — use `tap(handler)`.
- **`on('*', handler)` and `on([...], handler)`** overloads — use
  `tap(handler)` and `any([...], handler)` respectively.
- **Handler types `MultiEventHandler`, `WildcardEventHandler`**
  — use `EventSink` (for `any`) or `TapHandler` (for `tap`).
- **`GenericHandler` is no longer exported** — it was an internal type.
- **Per-event listener helpers (v2)** — `hasListenersFor`, `getListenerCountFor`,
  etc. without a scope parameter.
- **`listeners` and `ownListeners` `ReadonlyMap` getters (v2).**
- **`hasListeners` / `hasOwnListeners` / `hasDownstreamListeners` properties,
  `listenerCount`, and related per-scope method triplets** — use the scoped
  introspection API with `ListenerScope`.

### Fixed

- **Downstream listeners before `pipe()`** — when a downstream already has listeners
  (including via nested `pipe` links) at the moment `pipe(bus)` runs, the upstream
  bus now bubbles the corresponding add-listener lifecycle hooks, updates listener
  counts, and transitions to `active` as if those handlers had been present from the
  start. `unpipe` symmetrically bubbles remove hooks, clears downstream-scoped
  introspection, and marks the upstream bus idle when that downstream was its only
  remaining listener demand. `willIdle` / `idle` are not emitted when another downstream
  (or own listener) still has demand.
- **`scan` with `options.timeout` no longer schedules a timer when the evaluator settles
  eagerly** — if the evaluator resolves or rejects during eager evaluation (`eager: true`,
  the default), the scan is already settled before any timer would be needed, so none is
  created. Previously a timeout scan always armed its timer, leaving a pending timer for
  the full duration even though it could no longer affect the result — which kept Node
  processes and test runners alive until it fired. Behavior for scans that do not settle
  eagerly is unchanged: the timeout still cancels the scan after N milliseconds.
- **Variance:** a `Bus<Wide>` is assignable to `SubscriptionSurface<Narrow>`,
  `IntrospectionSurface<Narrow>`, and other narrower views, so consumers can
  declare a narrower event map while still preventing subscription to events
  outside it. The same Wide→Narrow assignability holds surface-to-surface.
  `scan`, `any`, `next`, `pipe`, and listener introspection methods
  participate in this narrowing.

### Internal

- Extracted lifecycle orchestration into `LifecycleManager` (`lifecycleManager.ts`).
- Extracted scanner pooling into a dedicated `ScannerPools` class.
- Expanded test coverage: logger thresholds and memory-pressure messages,
  error-handler failures, `subscriptionWrapper`, `emit` return value, and
  compile-time type-safety/variance assertions.

---

## Migrating from v2 to v3

| v2 (removed or changed) | v3 equivalent |
| --- | --- |
| `bus.on('*', handler)` | `bus.tap(handler)` |
| `allowUnhandledEvents: false` | `options.onUnhandledEvent: 'throw'` |
| `allowUnhandledEvents: true` (default) | `options.onUnhandledEvent: 'ignore'` (default) or omit |
| subclass `handleUnexpectedEvent` | `options.onUnhandledEvent: (event, payload) => { ... }` |
| `feeder.on('*', hub.emit)` | `feeder.pipe(hub)` |
| `bus.on([...events], handler)` | `bus.any([...events], handler)` |
| `bus.proxy(handler)` | `bus.tap(handler)` |
| `bus.every(handler)` | `bus.tap(handler)` |
| `const payload = await bus.next('foo')` → payload | `const {payload} = await bus.next('foo')` |
| `await bus.next([...])` → `undefined` | `const {event, payload} = await bus.next([...])` |
| `bus.next('*', ...)` | `bus.next([...events])` or `bus.scan('*', evaluator, options?)` — see [Wildcard (`'*'`) triggers on `next`](#wildcard--triggers-on-next) |
| `bus.scan({evaluator, trigger, ...})` | `bus.scan(trigger, evaluator, options?)` — object form deprecated |
| `bus.scan<typeof evaluator>(...)` | `bus.scan<ResolvedType>(...)` |
| `generateSubscription(dispose)` | `subscriptionWrapper(dispose)` |
| `EventHandler<Map, 'foo'>` | `EventHandler<Map, 'foo'>` (unchanged) |
| `MultiEventHandler<Map>` | `EventSink<Map>` |
| `WildcardEventHandler<Map>` | `TapHandler<Map>` |
| `GenericHandler` (exported) | *(internal; not part of the public API)* |
| `bus.listeners` | `bus.forEach((event, handlers) => ...)` or `bus.forEach((event, handlers) => ..., {scope: ListenerScope.ANY})` |
| `bus.listeners.get('foo')` | `bus.getListenersFor('foo')` or `bus.getListenersFor('foo', {scope: ListenerScope.ANY})` |
| `bus.ownListeners` | `bus.forEach((event, handlers) => ..., {scope: ListenerScope.OWN})` |
| `bus.hasListeners` *(property)* | `bus.hasListeners()` or `bus.hasListeners({scope: ListenerScope.ANY})` |
| `bus.hasOwnListeners` | `bus.hasListeners({scope: ListenerScope.OWN})` |
| `bus.hasDownstreamListeners` | `bus.hasListeners({scope: ListenerScope.DOWNSTREAM})` |
| `bus.listenerCount` | `bus.getListenerCount()` or `bus.getListenerCount({scope: ListenerScope.ANY})` |
| `bus.listenerEventCount` | `bus.getEventCount()` or `bus.getEventCount({scope: ListenerScope.ANY})` |
| `bus.ownListenerEventCount` | `bus.getEventCount({scope: ListenerScope.OWN})` |
| `bus.downstreamListenerEventCount` | `bus.getEventCount({scope: ListenerScope.DOWNSTREAM})` |
| `bus.hasListenersFor('foo')` | `bus.hasListenersFor('foo')` or `bus.hasListenersFor('foo', {scope: ListenerScope.ANY})` |
| `bus.hasOwnListenersFor('foo')` | `bus.hasListenersFor('foo', {scope: ListenerScope.OWN})` |
| `bus.hasDownstreamListenersFor('foo')` | `bus.hasListenersFor('foo', {scope: ListenerScope.DOWNSTREAM})` |
| `bus.getListenerCountFor('foo')` | `bus.getListenerCountFor('foo')` or `bus.getListenerCountFor('foo', {scope: ListenerScope.ANY})` |
| `bus.getOwnListenerCountFor('foo')` | `bus.getListenerCountFor('foo', {scope: ListenerScope.OWN})` |
| `bus.getDownstreamListenerCountFor('foo')` | `bus.getListenerCountFor('foo', {scope: ListenerScope.DOWNSTREAM})` |
| `bus.getListener('foo')` | `bus.getListenersFor('foo')` or `bus.getListenersFor('foo', {scope: ListenerScope.ANY})` |
| `bus.getOwnListener('foo')` | `bus.getListenersFor('foo', {scope: ListenerScope.OWN})` |
| `bus.getDownstreamListener('foo')` | `bus.getListenersFor('foo', {scope: ListenerScope.DOWNSTREAM})` |
| `bus.getListenerCount('foo')` | `bus.getListenerCountFor('foo')` or `bus.getListenerCountFor('foo', {scope: ListenerScope.ANY})` |
| `bus.getOwnListenerCount('foo')` | `bus.getListenerCountFor('foo', {scope: ListenerScope.OWN})` |
| `bus.getDownstreamListenerCount('foo')` | `bus.getListenerCountFor('foo', {scope: ListenerScope.DOWNSTREAM})` |
| `bus.forEachListener((handlers, event) => ...)` | `bus.forEach((event, handlers) => ...)` or `bus.forEach((event, handlers) => ..., {scope: ListenerScope.ANY})` |
| `bus.forEachOwnListener((handlers, event) => ...)` | `bus.forEach((event, handlers) => ..., {scope: ListenerScope.OWN})` |
| `bus.forEachDownstreamListener((handlers, event) => ...)` | `bus.forEach((event, handlers) => ..., {scope: ListenerScope.DOWNSTREAM})` |
| custom `Logger` with `info`/`warn`/`error`/`debug` as `(...args: any[]) => void` | accept `(record: StrongbusLogRecord) => void`; add `debug` if missing |
| `options.logger: console` (or console-shaped rest-arg sink) | omit `logger` (falls back to built-in console adapter), or wrap `record.message` / `record.context` |

Import `ListenerScope` from `'strongbus'` wherever the v3 column uses it. `ListenerScope.ANY` is equivalent to `ListenerScope.OWN | ListenerScope.DOWNSTREAM`. `ListenerScope.DOWNSTREAM` covers listeners on buses attached with `pipe(bus)` only, not `tap` handlers (those are `ListenerScope.OWN`).

### Custom `Logger`: record argument + required `debug`

`Logger` methods no longer take rest args. Each level receives one
`StrongbusLogRecord`:

```typescript
// v2
const logger: Logger = {
  info: (...args) => console.info(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  // debug often omitted
};

// v3
import {
  StrongbusLogCode,
  type Logger,
  type StrongbusLogRecord
} from 'strongbus';

const logger: Logger = {
  info(record) {
    console.info(record.message, record.context);
  },
  warn(record) {
    console.warn(record.message, record.context);
  },
  error(record) {
    console.error(record.message, record.context);
  },
  debug(record) {
    console.debug(record.message, record.context);
  }
};

// Discriminate without parsing message text:
function onLog(record: StrongbusLogRecord): void {
  if (record.code === StrongbusLogCode.DuplicateSubscription) {
    // ...
  }
}

// Omit `logger` to use the built-in console adapter.
new Bus();
```

`debug` is required alongside `info` / `warn` / `error`. Strongbus calls it when
`options.duplicateSubscriptionStrategy.logLevel` is `'debug'`. A no-op `debug`
is fine if you do not care about that level.

### `on` with arrays or the wildcard

`on` is now single-event only. Move array and wildcard subscriptions to `any`
and `tap`.

```typescript
// v2
bus.on('foo', onFoo);
bus.on(['foo', 'bar'], (event, payload) => { /* ... */ });
bus.on('*', (event, payload) => { /* ... */ });

// v3
bus.on('foo', onFoo);                                       // unchanged
bus.any(['foo', 'bar'], (event, payload) => { /* ... */ }); // arrays -> any
bus.tap(({event, payload}) => { /* ... */ });               // '*' -> tap
```

### `proxy` / `every` → `tap`

Both are removed; `tap` covers them.

```typescript
// v2
const sub = bus.proxy((event, payload) => { /* ... */ });
const sub2 = bus.every((event, payload) => { /* ... */ });

// v3 — the handler receives one correlated { event, payload } message
const sub = bus.tap(({event, payload}) => { /* ... */ });
```

### Hubs: `feeder.pipe(hub)`

v2 often used `feeder.on('*', hub.emit)`. v3 removes the `'*'` subscription; pipe feeders
into the hub directly:

```ts
feeder.pipe(hub);
```

For multi-hop bridges with disagreeing maps, use `mid.pipe(pred).pipe(leaf)` — see
[docs/pipe_limitations.md](./docs/pipe_limitations.md).

### `next` resolves with `{event, payload}`

```typescript
// v2
const payload = await bus.next('foo');        // payload: TEventMap['foo']
await bus.next(['foo', 'bar']);               // resolved with undefined

// v3
const {payload} = await bus.next('foo');      // payload: TEventMap['foo']
const {event, payload} = await bus.next(['foo', 'bar']);
// event is narrowed to 'foo' | 'bar'; payload is the matching payload type
```

### Wildcard (`'*'`) triggers on `next`

`next` no longer accepts `'*'` as a resolution or rejection trigger. `next` always resolves on the first
matching event. In the type system, the wider events are transparent to the narrower bus, however at runtime they do get piped into the narrower bus, so a wildcard handler could unintentionally resolve/reject a `next` on an event the narrow bus is oblivious to.

`scan` still accepts `trigger: '*'` because the evaluator can discriminate on `resolve.trigger` before
resolving.

```typescript
// before — compile-time allowed on next, payload typing was unsound
await bus.next('*');

// v3 — list events when using next
await bus.next(['foo', 'bar', 'baz']);

// v3 — wildcard with conditional resolve via scan
await bus.scan('*', (resolve) => {
  if (resolve.trigger.type === 'event' && shouldAccept(resolve.trigger)) {
    resolve(resolve.trigger);
  }
});
```

### `scan` signature and type argument

The positional form is preferred. The object form
`scan({evaluator, trigger, ...options})` is deprecated but still supported. The
type argument is the resolved value type (not the evaluator type). Inference from
a typed `evaluator` is unchanged.

```typescript
// v2
bus.scan<typeof myEvaluator>({evaluator: myEvaluator, trigger: 'foo'});

// v3 (preferred)
bus.scan<boolean>('foo', myEvaluator);
bus.scan<boolean>('foo', myEvaluator, {eager: false, pool: false, timeout: 1000});

// v3 (deprecated object form — still supported)
bus.scan<boolean>({evaluator: myEvaluator, trigger: 'foo'});

// inference is unchanged in both versions
const ready = await bus.scan('foo', myEvaluator);
```

### Renamed handler types

```typescript
// v2
import type {EventHandler, MultiEventHandler, WildcardEventHandler} from 'strongbus';

// v3 — single-event handlers, any sinks, and tap observers
import type {EventHandler, EventSink, TapHandler, PipedMessage} from 'strongbus';
```

`MultiEventHandler` maps to `EventSink` (the `(event, payload)` handler used by
`any`). `WildcardEventHandler` maps to `TapHandler`, which receives a single
correlated `{event, payload}` `PipedMessage` (`tap((message) => …)`). A
single-event handler that was typed via `EventHandler<Map, 'foo'>` in v2 is still
`EventHandler<Map, 'foo'>` in v3.

### Renamed subscription helper

```typescript
// v2
import {generateSubscription} from 'strongbus';

// v3
import {subscriptionWrapper} from 'strongbus';
```

### Narrower consumer views

Prefer `SubscriptionSurface<Narrow>` when a component should subscribe but not emit, or `IntrospectionSurface<Narrow>` when it only inspects listeners. A `Bus<Wide>` remains assignable to either narrower view.

```typescript
// v3
import type {SubscriptionSurface, IntrospectionSurface} from 'strongbus';

function consume(source: SubscriptionSurface<Pick<MyEvents, 'foo' | 'bar'>>) {
  source.on('foo', handler);
}

function inspect(source: IntrospectionSurface<Pick<MyEvents, 'foo' | 'bar'>>) {
  source.getListenerCountFor('foo');
}
```

### Listener introspection

```typescript
import {ListenerScope} from 'strongbus';

// v2
if (bus.hasListenersFor('foo')) { /* ... */ }
const count = bus.getListenerCountFor('foo');
const handlers = bus.listeners.get('foo');
for (const [event, set] of bus.listeners) { /* ... */ }

// v3 (scope / includeIncognito are optional)
if (bus.hasListenersFor('foo')) { /* ... */ }
const count = bus.getListenerCountFor('foo');
const handlers = bus.getListenersFor('foo');
bus.forEach((event, set) => { /* ... */ });
bus.forEach((event, set) => { /* ... */ }, {scope: ListenerScope.OWN});
bus.forEach((event, set) => { /* ... */ }, {scope: ListenerScope.DOWNSTREAM});
bus.hasListeners({includeIncognito: true});
```
