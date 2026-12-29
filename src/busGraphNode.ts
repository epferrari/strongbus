import type {EventDispatcher} from './eventDispatcher';
import type {IntrospectionManager} from './introspectionManager';
import {
  type DownstreamSnapshot,
  type LifecycleManager,
  type WillIdleHandled
} from './lifecycleManager';
import {type StrongbusLogger} from './strongbusLogger';
import type {EventMap, WILDCARD} from './types/events';
import type {GenericHandler, PipedMessage, PipePredicate} from './types/eventHandlers';
import {Lifecycle} from './types/lifecycle';
import {ListenerScope} from './types/listenerScope';
import type {MaterializedBusOptions} from './types/materializedBusOptions';
import type {MonitoringHook} from './types/surfaces/monitoringSurface';
import type {SubscribeOptions} from './types/surfaces/subscriptionSurface';
import type {EventKeys} from './types/utility';
import {EMPTY_MAP, EMPTY_SET} from './utils/emptyCollections';

/** @internal Options for attaching a pipe graph edge. */
export type DownstreamLinkOptions<TEventMap extends EventMap> = SubscribeOptions & {
  filter?: PipePredicate<TEventMap>;
};

/** @internal Listener lifecycle events a node forwards to the nodes that pipe into it. */
export type ForwardedLifecycle =
  | typeof Lifecycle.willAddListener
  | typeof Lifecycle.didAddListener
  | typeof Lifecycle.willRemoveListener
  | typeof Lifecycle.didRemoveListener;

type BusNodeEdge<TEventMap extends EventMap> = {
  incognito: boolean;
  filter?: PipePredicate<TEventMap>;
};

/**
 * Pure graph maps for pipe edges. Does not call peers or collaborators.
 */
class PipeGraphState<TEventMap extends EventMap> {
  public upstreams = EMPTY_SET as Set<BusGraphNode<TEventMap>>;
  public downstreams = EMPTY_MAP as Map<BusGraphNode<TEventMap>, BusNodeEdge<TEventMap>>;
  /** Live unsound `source → this → dest` paths that have already been warned. */
  public warnedUnsoundPaths = EMPTY_MAP as Map<
    BusGraphNode<TEventMap>,
    Set<BusGraphNode<TEventMap>>
  >;

  public addUpstream(node: BusGraphNode<TEventMap>): void {
    if(this.upstreams === EMPTY_SET) {
      this.upstreams = new Set();
    }
    this.upstreams.add(node);
  }

  public addDownstream(node: BusGraphNode<TEventMap>, edge: BusNodeEdge<TEventMap>): void {
    if(this.downstreams === EMPTY_MAP) {
      this.downstreams = new Map();
    }
    this.downstreams.set(node, edge);
  }

  public addWarnedUnsoundPath(source: BusGraphNode<TEventMap>, dests: Set<BusGraphNode<TEventMap>>): void {
    if(this.warnedUnsoundPaths === EMPTY_MAP) {
      this.warnedUnsoundPaths = new Map();
    }
    this.warnedUnsoundPaths.set(source, dests);
  }
}

/**
 * @internal
 * Base for {@link Bus}: owns the pipe graph and peer delivery via `protected`
 * methods so graph helpers are not part of the public `Bus` surface.
 */
export abstract class BusGraphNode<TEventMap extends EventMap = EventMap> {
  private readonly graph = new PipeGraphState<TEventMap>();

  protected abstract readonly options: MaterializedBusOptions;
  protected abstract readonly logger: StrongbusLogger<TEventMap>;
  protected abstract readonly lifecycle: LifecycleManager<TEventMap>;
  protected abstract readonly dispatcher: EventDispatcher<TEventMap>;
  protected abstract readonly introspection: IntrospectionManager<TEventMap>;

  /**
   * Subscribe to meta changes. Provided by {@link Bus} after lifecycle setup.
   */
  public abstract readonly hook: MonitoringHook<TEventMap>;

  public abstract readonly name: string;

  /**
   * Attach a graph edge to another node.
   */
  protected connectDownstreamNode(
    node: BusGraphNode<any>,
    options?: DownstreamLinkOptions<TEventMap>
  ): BusGraphNode<any> {
    if(node === this) {
      return node;
    }
    const {downstreams, upstreams} = this.graph;
    const downstream = node as BusGraphNode<TEventMap>;
    if(downstreams.has(downstream)) {
      const existing = downstreams.get(downstream);
      if(existing && !existing.filter && options?.filter) {
        this.logger.onUnsoundPipeEdgeFilterUpgrade(downstream.name);
      }
      return node;
    }

    if(downstream.hasDownstreamPathTo(this)) {
      this.logger.onCyclicPipe(downstream.name);
      return node;
    }

    const filter = options?.filter;
    const incognito = options?.incognito === true;
    this.graph.addDownstream(downstream, {incognito, filter});
    downstream.onConnectedAsDownstreamNode(this);
    if(!incognito) {
      this.lifecycle.onDownstreamAttached(this.buildSnapshot(downstream));
    }
    this.invalidateListenerCachesUpstream();
    if(!filter) {
      for(const upstream of upstreams) {
        this.warnUnsoundPath(upstream, downstream);
      }
    }
    this.logger.onDownstreamPipeAdded(this.graph.downstreams.size);
    return node;
  }

  /**
   * Remove a previously attached graph edge.
   */
  protected disconnectDownstreamNode(node: BusGraphNode<any>): void {
    const downstream = node as BusGraphNode<TEventMap>;
    const edge = this.graph.downstreams.get(downstream);
    if(!edge) {
      return;
    }
    const affected: BusGraphNode<TEventMap>[] = edge.incognito ? [] : [this, ...this.lifecycleAncestors()];
    // decided before anything is removed, so `willIdle` still precedes the removals
    const emptying = affected.filter(peer => peer.lifecycle.active
      && !peer.countRegistrationsUpTo(1, {from: this, to: downstream}));
    const snapshot = edge.incognito ? [] : this.buildSnapshot(downstream);
    // when there are removals to report, this node sends its `willIdle` just ahead of the last one
    const idlesDuringDetach = snapshot.length > 0 && emptying.includes(this);
    for(const peer of emptying) {
      // an earlier `willIdle` hook may have idled this one already
      if(peer.lifecycle.active && (peer !== this || !idlesDuringDetach)) {
        peer.lifecycle.emitWillIdle();
      }
    }
    this.lifecycle.onDownstreamDetached(snapshot, {willIdle: idlesDuringDetach});
    this.graph.downstreams.delete(downstream);
    downstream.onDisconnectedAsDownstreamNode(this);
    this.resolveWarnedPathsTo(downstream);
    this.invalidateListenerCachesUpstream();
    // rechecks every affected node, since a hook may have removed listeners during the removals
    for(const peer of affected) {
      peer.lifecycle.idleIfAbandoned({willIdleSent: emptying.includes(peer)});
    }
    this.logger.onDownstreamPipeRemoved(this.graph.downstreams.size);
  }

  /**
   * Registrations this node is heard through, its own and its downstreams'. Each counts once however
   * many routes lead to it, and the same function subscribed on two nodes counts twice. Stops at `cap`.
   * @param without - an edge to treat as already removed
   */
  protected countRegistrationsUpTo(
    cap: number,
    without?: {from: BusGraphNode<TEventMap>; to: BusGraphNode<TEventMap>}
  ): number {
    let count = this.introspection.getListenerCount({scope: ListenerScope.OWN});
    if(count >= cap) {
      return cap;
    }
    const reached = new Set<BusGraphNode<TEventMap>>([this]);
    for(const node of reached) {
      for(const [downstream, edge] of node.graph.downstreams) {
        if(edge.incognito || reached.has(downstream) || (node === without?.from && downstream === without.to)) {
          continue;
        }
        reached.add(downstream);
        count += downstream.introspection.getListenerCount({scope: ListenerScope.OWN});
        if(count >= cap) {
          return cap;
        }
      }
    }
    return count;
  }

  /**
   * Every node that receives this node's listener lifecycle, directly or transitively.
   */
  private lifecycleAncestors(): Set<BusGraphNode<TEventMap>> {
    if(!this.graph.upstreams.size) {
      return EMPTY_SET as Set<BusGraphNode<TEventMap>>;
    }
    const found = new Set<BusGraphNode<TEventMap>>([this]);
    // a Set also visits what is added while iterating it
    for(const node of found) {
      for(const upstream of node.graph.upstreams) {
        if(upstream.forwardsLifecycleFrom(node)) {
          found.add(upstream);
        }
      }
    }
    found.delete(this);
    return found;
  }

  private forwardsLifecycleFrom(downstream: BusGraphNode<TEventMap>): boolean {
    const edge = this.graph.downstreams.get(downstream);
    return Boolean(edge) && !edge.incognito;
  }

  /**
   * @param fromUpstream - true when *this* node is dispatching an event it received via pipe
   */
  protected propagate<T extends EventKeys<TEventMap>>(
    event: T,
    payload: TEventMap[T] | undefined,
    fromUpstream: boolean
  ): boolean {
    let handled = false;
    for(const [downstream, edge] of this.graph.downstreams) {
      if(fromUpstream) {
        if(!edge.filter) {
          continue;
        }
        const message = {event, payload} as PipedMessage<TEventMap>;
        if(!edge.filter(message)) {
          continue;
        }
      }
      handled = downstream.acceptFromUpstream(event as any, payload as any) || handled;
    }
    return handled;
  }

  protected releaseAllDownstreamEdges(): void {
    for(const downstream of this.graph.downstreams.keys()) {
      downstream.onDisconnectedAsDownstreamNode(this);
      this.resolveWarnedPathsTo(downstream);
    }
    this.graph.downstreams.clear();
    this.invalidateListenerCachesUpstream();
  }

  /**
   * Drops the cached combined listener maps of this node and of every node upstream of it. Call it
   * whenever this node's own listeners or downstream edges change, including incognito ones,
   * which never reach an upstream through lifecycle hooks.
   */
  protected invalidateListenerCachesUpstream(): void {
    this.introspection.invalidateCombinedListenerCache();
    if(!this.graph.upstreams.size) {
      return;
    }
    // `visited` keeps a diamond from being walked twice and a cycle from being walked forever
    const visited = new Set<BusGraphNode<TEventMap>>([this]);
    const pending: BusGraphNode<TEventMap>[] = [...this.graph.upstreams];
    while(pending.length) {
      const node = pending.pop();
      if(visited.has(node)) {
        continue;
      }
      visited.add(node);
      node.introspection.invalidateCombinedListenerCache();
      for(const upstream of node.graph.upstreams) {
        pending.push(upstream);
      }
    }
  }

  /**
   * Disconnect every downstream via {@link BusGraphNode.disconnectDownstreamNode}, so
   * this node's lifecycle and listener accounting see each removal.
   */
  protected disconnectAllDownstreamNodes(includeIncognito: boolean = true): void {
    for(const [downstream, edge] of [...this.graph.downstreams]) {
      if(includeIncognito || !edge.incognito) {
        this.disconnectDownstreamNode(downstream);
      }
    }
  }

  /**
   * Have every upstream drop its edge to this node.
   * @param includeIncognito - when `false`, upstreams that pipe in incognito keep their edge
   */
  protected releaseAllUpstreamEdges(includeIncognito: boolean = true): void {
    for(const upstream of [...this.graph.upstreams]) {
      if(includeIncognito || !upstream.graph.downstreams.get(this)?.incognito) {
        upstream.disconnectDownstreamNode(this);
      }
    }
  }

  protected hasDownstream(): boolean {
    return this.graph.downstreams.size > 0;
  }

  protected someDownstream(
    includeIncognito: boolean,
    fn: (downstream: IntrospectionManager<TEventMap>) => boolean
  ): boolean {
    for(const [downstream, edge] of this.graph.downstreams) {
      if(edge.incognito && !includeIncognito) {
        continue;
      }
      if(fn(downstream.introspection)) {
        return true;
      }
    }
    return false;
  }

  protected forEachDownstream(
    fn: (downstream: {
      getCombinedListenersMap(
        includeIncognito: boolean
      ): ReadonlyMap<EventKeys<TEventMap>|WILDCARD, ReadonlySet<GenericHandler>>;
      incognito: boolean;
    }) => void
  ): void {
    for(const [downstream, edge] of this.graph.downstreams) {
      fn({
        getCombinedListenersMap: (includeIncognito) =>
          downstream.getCombinedListenersMap(includeIncognito),
        incognito: edge.incognito
      });
    }
  }

  /**
   * Accept an event received via an upstream pipe edge.
   */
  protected acceptFromUpstream(event: any, payload?: any): boolean {
    return this.dispatcher.dispatchEvent(event, payload, true);
  }

  /**
   * Tell every upstream that pipes into this node, except incognito ones, that this node's
   * listeners changed. A failure reaching one upstream is reported on this node's error hooks and
   * does not stop the rest.
   */
  protected forwardListenerLifecycle(
    event: ForwardedLifecycle,
    subject: EventKeys<TEventMap>|WILDCARD,
    willIdleHandled?: WillIdleHandled
  ): void {
    const {upstreams} = this.graph;
    if(!upstreams.size) {
      return;
    }
    // callbacks may pipe or unpipe; iterate a snapshot so edge changes wait for the next round
    for(const upstream of [...upstreams]) {
      if(!upstream.forwardsLifecycleFrom(this)) {
        continue;
      }
      try {
        const {lifecycle} = upstream;
        switch(event) {
          case Lifecycle.willAddListener:
            lifecycle.onDownstreamWillAdd(subject);
            break;
          case Lifecycle.didAddListener:
            lifecycle.onDownstreamDidAdd(subject);
            break;
          case Lifecycle.willRemoveListener:
            lifecycle.onDownstreamWillRemove(subject, willIdleHandled);
            break;
          case Lifecycle.didRemoveListener:
            lifecycle.onDownstreamDidRemove(subject);
            break;
        }
      } catch(e) {
        this.lifecycle.reportHandlerError(e, event);
      }
    }
  }

  /**
   * Called when another node attaches an inbound pipe to this instance.
   */
  protected onConnectedAsDownstreamNode(node: BusGraphNode<TEventMap>): void {
    const {upstreams, downstreams} = this.graph;
    if(upstreams.has(node)) {
      return;
    }
    this.graph.addUpstream(node);
    for(const [downstream, edge] of downstreams) {
      if(!edge.filter) {
        this.warnUnsoundPath(node, downstream);
      }
    }
  }

  /**
   * Called when an inbound pipe to this instance is removed.
   */
  protected onDisconnectedAsDownstreamNode(node: BusGraphNode<TEventMap>): void {
    const {upstreams, warnedUnsoundPaths} = this.graph;
    if(!upstreams.has(node)) {
      return;
    }
    const warnedDests = warnedUnsoundPaths.get(node);
    if(warnedDests) {
      for(const dest of warnedDests) {
        this.infoResolvedUnsoundPath(node, dest);
      }
      warnedUnsoundPaths.delete(node);
    }
    upstreams.delete(node);
  }

  protected getCombinedListenersMap(
    includeIncognito = false
  ): ReadonlyMap<EventKeys<TEventMap>|WILDCARD, ReadonlySet<GenericHandler>> {
    return this.introspection.getCombinedListenersMap(includeIncognito);
  }

  private warnUnsoundPath(
    source: BusGraphNode<TEventMap>,
    dest: BusGraphNode<TEventMap>
  ): void {
    let warnedDests = this.graph.warnedUnsoundPaths.get(source);
    if(!warnedDests) {
      warnedDests = new Set();
      this.graph.addWarnedUnsoundPath(source, warnedDests);
    }
    if(warnedDests.has(dest)) {
      return;
    }
    warnedDests.add(dest);
    this.logger.onUnsoundPipeGraph(source.name, dest.name);
  }

  private resolveWarnedPathsTo(dest: BusGraphNode<TEventMap>): void {
    for(const source of this.graph.upstreams) {
      const warnedDests = this.graph.warnedUnsoundPaths.get(source);
      if(!warnedDests?.has(dest)) {
        continue;
      }
      warnedDests.delete(dest);
      if(!warnedDests.size) {
        this.graph.warnedUnsoundPaths.delete(source);
      }
      this.infoResolvedUnsoundPath(source, dest);
    }
  }

  private infoResolvedUnsoundPath(
    source: BusGraphNode<TEventMap>,
    dest: BusGraphNode<TEventMap>
  ): void {
    this.logger.onUnsoundPipeGraphResolved(source.name, dest.name);
  }

  private buildSnapshot(downstream: BusGraphNode<TEventMap>): DownstreamSnapshot<TEventMap> {
    return snapshotFromListenersMap(downstream.getCombinedListenersMap(false));
  }

  /**
   * Whether `target` is reachable from this node by following downstream edges, incognito ones
   * included. Iterative, so a long chain cannot overflow the stack.
   */
  private hasDownstreamPathTo(target: BusGraphNode<TEventMap>): boolean {
    const visited = new Set<BusGraphNode<TEventMap>>();
    const pending: BusGraphNode<TEventMap>[] = [this];
    while(pending.length) {
      const node = pending.pop();
      if(node === target) {
        return true;
      }
      if(visited.has(node)) {
        continue;
      }
      visited.add(node);
      for(const next of node.graph.downstreams.keys()) {
        pending.push(next);
      }
    }
    return false;
  }
}

function snapshotFromListenersMap<TEventMap extends EventMap>(
  listeners: ReadonlyMap<EventKeys<TEventMap>|WILDCARD, ReadonlySet<GenericHandler>>
): DownstreamSnapshot<TEventMap> {
  const snapshot: DownstreamSnapshot<TEventMap> = [];
  for(const [event, handlers] of listeners) {
    if(!handlers.size) {
      continue;
    }
    snapshot.push({event, count: handlers.size});
  }
  return snapshot;
}
