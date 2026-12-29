import type {ForwardedLifecycle} from './busGraphNode';
import {type StrongbusLogger} from './strongbusLogger';
import type {MaterializedBusOptions} from './types/materializedBusOptions';
import {Lifecycle} from './types/lifecycle';
import type {GenericHandler} from './types/eventHandlers';
import type {EventMap, WILDCARD} from './types/events';
import type {MonitoringHook} from './types/surfaces/monitoringSurface';
import type {EventKeys} from './types/utility';
import {subscriptionWrapper} from './utils/subscriptionWrapper';
import {normalizeError} from './utils/normalizeError';
import {EMPTY_MAP} from './utils/emptyCollections';
import {over} from './utils/over';

/** @internal Downstream listener counts captured when attaching/detaching a pipe edge. */
export type DownstreamSnapshotEntry<TEventMap extends EventMap> = {
  event: EventKeys<TEventMap>|WILDCARD;
  count: number;
};

/** @internal */
export type DownstreamSnapshot<TEventMap extends EventMap> = DownstreamSnapshotEntry<TEventMap>[];

/**
 * Buses that a removal must not send `willIdle` to. Shared by every bus the removal is forwarded to,
 * since pipes can lead it to one of them more than once.
 * @internal
 */
export type WillIdleHandled = {
  has(bus: object): boolean;
  add(bus: object): void;
};

/** For the removals a pipe detach reports: the detaching bus decides every `willIdle`. */
const ALL_HANDLED: WillIdleHandled = {has: () => true, add: () => undefined};

type LifecycleOptions = Pick<
  MaterializedBusOptions,
  'coalesceDownstreamLifecycleEvents' | 'suppressDefaultUnhandledErrorLogging'
>;

/**
 * Bus bookkeeping callbacks supplied to {@link LifecycleManager}.
 * Shared resources (`logger`, `options`) are constructor deps, not host fields.
 * @internal
 */
export interface LifecycleHost<TEventMap extends EventMap> {
  hasListeners(): boolean;
  /** Subscriptions this bus is heard through, its own and downstream, stopping at `cap`. */
  getRegistrationCountUpTo(cap: number): number;
  /** The listener count for one event, which may stop counting at `cap`. */
  getListenerCountForUpTo(event: EventKeys<TEventMap>|WILDCARD, cap: number): number;
  accountForDownstreamListeners(event: EventKeys<TEventMap>|WILDCARD, count: number): void;
  accountForRemovedDownstreamListeners(event: EventKeys<TEventMap>|WILDCARD, count: number): void;
  forwardListenerLifecycle(
    event: ForwardedLifecycle,
    subject: EventKeys<TEventMap>|WILDCARD,
    willIdleHandled?: WillIdleHandled
  ): void;
}

/**
 * Owns active/idle state and lifecycle hook dispatch for a {@link Bus}.
 * @internal
 */
export class LifecycleManager<TEventMap extends EventMap = EventMap> {
  private handlers = EMPTY_MAP as Map<Lifecycle, HandlerEntry>;
  private readonly host: LifecycleHost<TEventMap>;
  private readonly options: LifecycleOptions;
  private readonly logger: StrongbusLogger<TEventMap>;

  private _active = false;

  constructor(params: {
    host: LifecycleHost<TEventMap>;
    options: LifecycleOptions;
    logger: StrongbusLogger<TEventMap>;
  }) {
    this.host = params.host;
    this.options = params.options;
    this.logger = params.logger;
  }

  private get coalesceDownstreamLifecycleEvents(): boolean {
    return this.options.coalesceDownstreamLifecycleEvents;
  }

  public get active(): boolean {
    return this._active;
  }

  /**
   * Go idle if removing a pipe edge left no listeners.
   */
  public idleIfAbandoned({willIdleSent}: {willIdleSent: boolean}): void {
    if(!this._active || this.host.hasListeners()) {
      return;
    }
    if(!willIdleSent) {
      this.emitWillIdle();
    }
    // a willIdle handler may have subscribed again
    if(this._active && !this.host.hasListeners()) {
      this._active = false;
      this.emitLifecycleEvent(Lifecycle.idle, null);
    }
  }

  public hook: MonitoringHook<TEventMap> = ((
    event,
    handler
  ) => {
    if(this.handlers === EMPTY_MAP) {
      this.handlers = new Map();
    }
    addHandler(this.handlers, event, handler);
    return subscriptionWrapper(() => removeHandler(this.handlers, event, handler));
  }) as MonitoringHook<TEventMap>;

  public monitor(handler: (activeState: boolean) => void) {
    return subscriptionWrapper(over([
      this.hook(Lifecycle.active, () => handler(true)),
      this.hook(Lifecycle.idle, () => handler(false))
    ]));
  }

  public ownListenerWillAdd(event: EventKeys<TEventMap>|WILDCARD): void {
    if(!this._active) {
      this.emitLifecycleEvent(Lifecycle.willActivate, null);
    }
    this.emitLifecycleEvent(Lifecycle.willAddListener, event);
  }

  public ownListenerDidAdd(event: EventKeys<TEventMap>|WILDCARD): void {
    this.emitLifecycleEvent(Lifecycle.didAddListener, event);
    if(!this._active && this.host.hasListeners()) {
      this._active = true;
      this.emitLifecycleEvent(Lifecycle.active, null);
    }
  }

  public emitWillIdle(): void {
    this.emitLifecycleEvent(Lifecycle.willIdle, null);
  }

  public ownListenerWillRemove(
    event: EventKeys<TEventMap>|WILDCARD,
    willIdleHandled: WillIdleHandled = new Set()
  ): void {
    // only none, one or several matters here, so counting stops at two
    const eventHandlerCount = this.host.getListenerCountForUpTo(event, 2);
    if(eventHandlerCount) {
      if(this._active && eventHandlerCount === 1 && !willIdleHandled.has(this)
          && this.host.getRegistrationCountUpTo(2) === 1) {
        willIdleHandled.add(this);
        this.emitWillIdle();
      }
      this.emitLifecycleEvent(Lifecycle.willRemoveListener, event, willIdleHandled);
    }
  }

  public ownListenerDidRemove(event: EventKeys<TEventMap>|WILDCARD): void {
    this.emitLifecycleEvent(Lifecycle.didRemoveListener, event);
    if(this._active && !this.host.hasListeners()) {
      this._active = false;
      this.emitLifecycleEvent(Lifecycle.idle, null);
    }
  }

  public onDownstreamWillAdd(event: EventKeys<TEventMap>|WILDCARD): void {
    this.ownListenerWillAdd(event);
  }

  public onDownstreamDidAdd(event: EventKeys<TEventMap>|WILDCARD): void {
    this.host.accountForDownstreamListeners(event, 1);
    this.emitLifecycleEvent(Lifecycle.didAddListener, event);
    if(!this._active && this.host.hasListeners()) {
      this._active = true;
      this.emitLifecycleEvent(Lifecycle.active, null);
    }
  }

  public onDownstreamWillRemove(event: EventKeys<TEventMap>|WILDCARD, willIdleHandled?: WillIdleHandled): void {
    this.ownListenerWillRemove(event, willIdleHandled);
  }

  public onDownstreamDidRemove(event: EventKeys<TEventMap>|WILDCARD): void {
    this.host.accountForRemovedDownstreamListeners(event, 1);
    this.emitLifecycleEvent(Lifecycle.didRemoveListener, event);
    if(this._active && !this.host.hasListeners()) {
      this._active = false;
      this.emitLifecycleEvent(Lifecycle.idle, null);
    }
  }

  public onDownstreamAttached(snapshot: DownstreamSnapshot<TEventMap>): void {
    let total = 0;
    for(const {count} of snapshot) {
      total += count;
    }
    if(!total) {
      return;
    }

    const activationPending = !this._active;

    if(activationPending) {
      this.emitLifecycleEvent(Lifecycle.willActivate, null);
    }

    for(const {event, count} of snapshot) {
      const addEmissions = this.coalesceDownstreamLifecycleEvents ? 1 : count;
      const listenersPerAdd = this.coalesceDownstreamLifecycleEvents ? count : 1;

      for(let i = 0; i < addEmissions; i++) {
        this.emitLifecycleEvent(Lifecycle.willAddListener, event);
        this.host.accountForDownstreamListeners(event, listenersPerAdd);
        this.emitLifecycleEvent(Lifecycle.didAddListener, event);
        if(activationPending && !this._active && this.host.hasListeners()) {
          this._active = true;
          this.emitLifecycleEvent(Lifecycle.active, null);
        }
      }
    }
  }

  /**
   * Reports the removals. The caller, which knows the edge, decides whether the bus goes idle.
   * @param willIdle - send `willIdle` ahead of the last removal
   */
  public onDownstreamDetached(snapshot: DownstreamSnapshot<TEventMap>, {willIdle}: {willIdle: boolean}): void {
    let remaining = 0;
    for(const {count} of snapshot) {
      remaining += count;
    }

    for(const {event, count} of snapshot) {
      const removeEmissions = this.coalesceDownstreamLifecycleEvents ? 1 : count;
      const listenersPerRemove = this.coalesceDownstreamLifecycleEvents ? count : 1;

      for(let i = 0; i < removeEmissions; i++) {
        if(willIdle && this._active && remaining === listenersPerRemove) {
          this.emitWillIdle();
        }
        this.emitLifecycleEvent(Lifecycle.willRemoveListener, event, ALL_HANDLED);
        this.host.accountForRemovedDownstreamListeners(event, listenersPerRemove);
        this.emitLifecycleEvent(Lifecycle.didRemoveListener, event);
        remaining -= listenersPerRemove;
      }
    }
  }

  public reportHandlerError(
    error: unknown,
    event: EventKeys<TEventMap>|WILDCARD | Lifecycle
  ): void {
    const normalized = normalizeError(error);
    if(this.handlers.has(Lifecycle.error)) {
      this.emitLifecycleEvent(Lifecycle.error, {error: normalized, event});
    } else if(!this.options.suppressDefaultUnhandledErrorLogging) {
      this.logger.onUnhandledError(event, normalized);
    }
  }

  public destroy(): void {
    this.emitLifecycleEvent(Lifecycle.willDestroy, null);
    this.handlers = EMPTY_MAP;
  }

  private emitLifecycleEvent<L extends Lifecycle>(
    event: L,
    payload: Lifecycle.EventMap<TEventMap>[L],
    willIdleHandled?: WillIdleHandled
  ): void {
    const entry = this.handlers.get(event);
    if(typeof entry === 'function') {
      this.invokeLifecycleHandler(entry, event, payload);
    } else if(entry) {
      for(const fn of entry) {
        this.invokeLifecycleHandler(fn, event, payload);
      }
    }
    if(isForwardedLifecycle(event)) {
      this.host.forwardListenerLifecycle(event, payload as EventKeys<TEventMap>|WILDCARD, willIdleHandled);
    }
  }

  private invokeLifecycleHandler<L extends Lifecycle>(
    fn: GenericHandler,
    event: L,
    payload: Lifecycle.EventMap<TEventMap>[L]
  ): void {
    try {
      const execution = fn(payload);

      (execution as Promise<any>)?.catch?.((e) => {
        if(event === Lifecycle.error) {
          const errorPayload = payload as Lifecycle.EventMap<TEventMap>['error'];
          this.logger.onAsyncErrorHandlerFailed({
              errorHandler: fn.name,
              errorHandlerError: e,
              originalEvent: errorPayload.event,
              eventHandlerError: errorPayload.error
          });
        } else {
          this.reportHandlerError(e, event);
        }
      });
    } catch(e) {
      if(event === Lifecycle.error) {
        const errorPayload = payload as Lifecycle.EventMap<TEventMap>['error'];
        this.logger.onErrorHandlerFailed({
            errorHandler: fn.name,
            errorHandlerError: e,
            originalEvent: errorPayload.event,
            eventHandlerError: errorPayload.error
        });
      } else {
        this.reportHandlerError(e, event);
      }
    }
  }
}

function isForwardedLifecycle(event: Lifecycle): event is ForwardedLifecycle {
  return event === Lifecycle.willAddListener
    || event === Lifecycle.didAddListener
    || event === Lifecycle.willRemoveListener
    || event === Lifecycle.didRemoveListener;
}

/** A lone handler is stored bare; a `Set` is only allocated once a second handler is added. */
type HandlerEntry = GenericHandler | Set<GenericHandler>;

function addHandler<TKey>(bus: Map<TKey, HandlerEntry>, event: TKey, handler: GenericHandler): void {
  if(!handler) {
    return;
  }
  const prev = bus.get(event);
  if(!prev) {
    bus.set(event, handler);
  } else if(typeof prev === 'function') {
    if(prev !== handler) {
      bus.set(event, new Set([prev, handler]));
    }
  } else {
    const next = new Set<GenericHandler>(prev);
    next.add(handler);
    bus.set(event, next);
  }
}

function removeHandler<TKey>(bus: Map<TKey, HandlerEntry>, event: TKey, handler: GenericHandler): void {
  const entry = bus.get(event);
  if(entry === handler) {
    bus.delete(event);
  } else if(entry && typeof entry !== 'function') {
    entry.delete(handler);
    // a stored Set always holds at least two handlers, so one left means it goes back to bare
    if(entry.size === 1) {
      const [remaining] = entry;
      bus.set(event, remaining);
    }
  }
}
