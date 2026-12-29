
import {CancelablePromise, parallel, sleep, TimeoutExpiredError} from 'jaasync';

import * as Strongbus from './';
import type {Scanner} from './scanner';
import {DOWNSTREAM_PIPES, StrongbusLogMessages} from './strongbusLogger';
import type {Logger} from './types/logger';
import {INTERNAL_PROMISE} from './utils/internalPromiseSymbol';
import type {EventMap} from './types/events';
import type {EventKeys, VoidEventKeys} from './types/utility';
import {over} from './utils/over';
import {bytesRetainedPer} from './support/heapFootprint';

type TestEventMap = {
  foo: string;
  bar: boolean;
  baz: number;
  quo: void;
};

const ALL_TEST_EVENTS: EventKeys<TestEventMap>[] = ['foo', 'bar', 'baz', 'quo'];

class DownstreamTestBus<T extends EventMap = TestEventMap> extends Strongbus.Bus<T> {
  private readonly emulateListenerCount: boolean = false;
  constructor(options: Strongbus.Options & {emulateListenerCount?: boolean}) {
    super(options);
    this.emulateListenerCount = options.emulateListenerCount;
  }

  public emit<E extends VoidEventKeys<T>>(event: E, payload?: null | undefined): boolean;
  public emit<E extends EventKeys<T>>(event: E, payload: T[E]): boolean;
  public emit<E extends EventKeys<T>>(event: E, payload?: T[E]): boolean {
    super.emit(event as any, payload as any);
    return this.emulateListenerCount;
  }

  protected acceptFromUpstream(event: any, payload?: any): boolean {
    super.acceptFromUpstream(event, payload);
    return this.emulateListenerCount;
  }
}

describe('Strongbus.Bus', () => {
  let bus: Strongbus.Bus<TestEventMap>;
  let singleEventHandler: jasmine.Spy;
  let eventSink: jasmine.Spy;

  beforeEach(() => {
    bus = new Strongbus.Bus<TestEventMap>();
    singleEventHandler = jasmine.createSpy('singleEventHandler');
    eventSink = jasmine.createSpy('eventSink');
  });

  describe('#constructor', () => {
    it('overloads the instance\'s internal emitter\'s emit method to invoke * listeners on every event raised', () => {
      bus.on('foo', singleEventHandler);
      bus.tap(eventSink);

      bus.emit('foo', 'eagle');
      expect(singleEventHandler).toHaveBeenCalledWith('eagle');
      expect(eventSink).toHaveBeenCalledWith({event: 'foo', payload: 'eagle'});
    });

    describe('leakDetection', () => {
      it('enables leak detection with default thresholds and boundary cadence', () => {
        const {leakDetection} = (bus as any).options;
        expect(leakDetection).toEqual({
          enabled: true,
          thresholds: {info: 100, warn: 500, error: Infinity},
          cadence: 'boundary',
          downstreamPipes: false
        });
      });

      it('allows setting custom thresholds', () => {
        bus = new Strongbus.Bus<TestEventMap>({
          leakDetection: {
            thresholds: {
              info: 7,
              warn: 14,
              error: 21
            }
          }
        });

        const {leakDetection} = (bus as any).options;
        expect(leakDetection.thresholds).toEqual({info: 7, warn: 14, error: 21});
      });

      it('accepts the deprecated thresholds and verbose options', () => {
        bus = new Strongbus.Bus<TestEventMap>({
          thresholds: {info: 7},
          verbose: true
        });

        const {leakDetection} = (bus as any).options;
        expect(leakDetection.thresholds).toEqual({info: 7, warn: 500, error: Infinity});
        expect(leakDetection.cadence).toBe('every');
      });

      it('prefers leakDetection over the deprecated options', () => {
        bus = new Strongbus.Bus<TestEventMap>({
          thresholds: {info: 7, warn: 14},
          verbose: true,
          leakDetection: {thresholds: {info: 3}, cadence: 'boundary'}
        });

        const {leakDetection} = (bus as any).options;
        expect(leakDetection.thresholds).toEqual({info: 3, warn: 14, error: Infinity});
        expect(leakDetection.cadence).toBe('boundary');
      });

      it('disables leak detection when set to false', () => {
        bus = new Strongbus.Bus<TestEventMap>({leakDetection: false});

        const {leakDetection} = (bus as any).options;
        expect(leakDetection.enabled).toBeFalse();
      });

      it('defaults coalesceDownstreamLifecycleEvents to true', () => {
        const options: Strongbus.Options = (bus as any).options;
        expect(options.coalesceDownstreamLifecycleEvents).toBeTrue();
      });

      it('defaults suppressDefaultUnhandledErrorLogging to true', () => {
        const options: Strongbus.Options = (bus as any).options;
        expect(options.suppressDefaultUnhandledErrorLogging).toBeTrue();
      });
    });

    describe('given an unhandled event is raised', () => {
      describe('and given `options.onUnhandledEvent` is `\'throw\'`', () => {
        it('throws', () => {
          bus = new Strongbus.Bus({onUnhandledEvent: 'throw'});
          expect(() => bus.emit('foo', 'oops')).toThrowError(/unexpected message type 'foo'/);
        });
      });
      describe('and given `options.onUnhandledEvent` is a function', () => {
        it('invokes the callback with the event and payload', () => {
          const onUnhandledEvent = jasmine.createSpy('onUnhandledEvent');
          bus = new Strongbus.Bus({onUnhandledEvent});
          bus.emit('foo', 'oops');

          expect(onUnhandledEvent).toHaveBeenCalledWith('foo', 'oops');
        });
      });
      describe('and given `options.onUnhandledEvent` is `\'ignore\'` (default)', () => {
        it('does not throw', () => {
          expect(() => bus.emit('foo', 'oops')).not.toThrow();
        });
      });
    });
  });

  describe('Bus.configure', () => {
    let baseline: Strongbus.Options;

    beforeAll(() => {
      baseline = {...(new Strongbus.Bus() as any).options};
    });

    afterEach(() => {
      Strongbus.Bus.configure(baseline);
    });

    it('merges partial options onto static defaults for new instances', () => {
      Strongbus.Bus.configure({
        onUnhandledEvent: 'throw',
        leakDetection: {thresholds: {warn: 12}}
      });

      const configured = new Strongbus.Bus<TestEventMap>();
      const options = (configured as any).options;

      expect(options.onUnhandledEvent).toBe('throw');
      expect(options.leakDetection.cadence).toBe('boundary');
      expect(options.leakDetection.thresholds).toEqual({info: 100, warn: 12, error: Infinity});
    });

    it('accumulates successive configure calls', () => {
      Strongbus.Bus.configure({onUnhandledEvent: 'throw'});
      Strongbus.Bus.configure({leakDetection: {cadence: 'every'}});
      Strongbus.Bus.configure({leakDetection: {thresholds: {info: 3}}});

      const options = (new Strongbus.Bus() as any).options;
      expect(options.onUnhandledEvent).toBe('throw');
      expect(options.leakDetection.cadence).toBe('every');
      expect(options.leakDetection.thresholds.info).toBe(3);
    });

    it('keeps leak detection settings while disabled, and restores them when re-enabled', () => {
      Strongbus.Bus.configure({leakDetection: {thresholds: {info: 3}}});
      Strongbus.Bus.configure({leakDetection: false});
      expect((new Strongbus.Bus() as any).options.leakDetection.enabled).toBeFalse();

      Strongbus.Bus.configure({leakDetection: {cadence: 'every'}});
      const {leakDetection} = (new Strongbus.Bus() as any).options;
      expect(leakDetection.enabled).toBeTrue();
      expect(leakDetection.thresholds.info).toBe(3);
      expect(leakDetection.cadence).toBe('every');
    });

    it('merges successive downstreamPipes thresholds, and replaces them with a boolean', () => {
      Strongbus.Bus.configure({leakDetection: {downstreamPipes: {thresholds: {info: 5}}}});
      Strongbus.Bus.configure({leakDetection: {downstreamPipes: {thresholds: {warn: 9}}}});
      expect((new Strongbus.Bus() as any).options.leakDetection.downstreamPipes).toEqual({thresholds: {info: 5, warn: 9}});

      Strongbus.Bus.configure({leakDetection: {downstreamPipes: true}});
      expect((new Strongbus.Bus() as any).options.leakDetection.downstreamPipes).toBeTrue();
    });

    it('re-enables leak detection through the deprecated thresholds option', () => {
      Strongbus.Bus.configure({leakDetection: false});
      Strongbus.Bus.configure({thresholds: {info: 3}});

      const {leakDetection} = (new Strongbus.Bus() as any).options;
      expect(leakDetection.enabled).toBeTrue();
      expect(leakDetection.thresholds.info).toBe(3);
    });

    it('re-enables leak detection through the deprecated verbose option', () => {
      Strongbus.Bus.configure({leakDetection: false});
      Strongbus.Bus.configure({verbose: false});

      const {leakDetection} = (new Strongbus.Bus() as any).options;
      expect(leakDetection.enabled).toBeTrue();
      expect(leakDetection.cadence).toBe('boundary');
    });

    it('re-enables leak detection through the deprecated static setters', () => {
      Strongbus.Bus.configure({leakDetection: false});
      Strongbus.Bus.defaultThresholds = {warn: 7};
      expect((new Strongbus.Bus() as any).options.leakDetection).toEqual(
        jasmine.objectContaining({enabled: true, thresholds: {info: 100, warn: 7, error: Infinity}})
      );

      Strongbus.Bus.configure({leakDetection: false});
      Strongbus.Bus.verbose = true;
      expect((new Strongbus.Bus() as any).options.leakDetection).toEqual(
        jasmine.objectContaining({enabled: true, cadence: 'every'})
      );
    });

    it('prefers leakDetection: false over deprecated options in the same call', () => {
      Strongbus.Bus.configure({leakDetection: false, thresholds: {info: 3}, verbose: true});

      const {leakDetection} = (new Strongbus.Bus() as any).options;
      expect(leakDetection.enabled).toBeFalse();
      expect(leakDetection.thresholds.info).toBe(3);
      expect(leakDetection.cadence).toBe('every');
    });

    it('logs again once deprecated thresholds are configured after leakDetection: false', () => {
      const logger: jasmine.SpyObj<Logger> = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
      Strongbus.Bus.configure({leakDetection: false});
      Strongbus.Bus.configure({thresholds: {info: 2}});
      const configured = new Strongbus.Bus<TestEventMap>({name: 'Configured', logger});

      configured.on('foo', () => undefined);
      configured.on('foo', () => undefined);

      expect(logger.info).toHaveBeenCalledOnceWith(
        StrongbusLogMessages.infoThresholdReached('Configured Bus', 2, 'foo')
      );
    });

    it('does not apply name via configure', () => {
      Strongbus.Bus.configure({name: 'App'} as Strongbus.Options);

      const options: Strongbus.Options = (new Strongbus.Bus() as any).options;
      expect(options.name).toBe('Anonymous');
    });
  });

  describe('logging options', () => {

    describe('given options.logger is a Logger instance', () => {
      loggingSpecs(jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']));
    });

    describe('given options.logger is a LoggerProvider', () => {
      loggingSpecs(() => jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']));
    });

    function loggingSpecs(p: jasmine.SpyObj<Logger>|(() => jasmine.SpyObj<Logger>)): void {
      let provider: jasmine.SpyObj<Logger>|(() => jasmine.SpyObj<Logger>);
      let logger: jasmine.SpyObj<Logger>;

      function addListeners(numListenersToAdd: number): Strongbus.Subscription[] {
        const unsubs = new Array(numListenersToAdd);
        for(let i = 0; i < numListenersToAdd; i++) {
          unsubs[i] = bus.on('bar', () => true);
        }
        return unsubs;
      }

      function resetLogSpies() {
        logger.info.calls.reset();
        logger.warn.calls.reset();
        logger.error.calls.reset();
      }

      beforeEach(() => {
        if(typeof p === 'function') {
          // resolve once up front so assertions can use `logger` even when a test
          // emits no log lines (e.g. verbose mode at the exact info threshold).
          logger = p();
          provider = () => logger;
        } else {
          logger = provider = p;
        }
      });

      afterEach(() => {
        resetLogSpies();
      });

      describe('when adding a listener and listener count for an event exceeds a configured threshold', () => {
        describe('given `options.verbose=false` (default)', () => {
          it('logs only when a multiple of a threshold is reached', () => {
            bus = new Strongbus.Bus<TestEventMap>({
              name: 'Foo',
              logger: provider,
              thresholds: {
                info: 10,
                warn: 25,
                error: 60
              }
            });

            addListeners(10);
            // 10th triggers info about reaching threshold
            expect(logger.info).toHaveBeenCalledWith(
              StrongbusLogMessages.infoThresholdReached('Foo Bus', 10, 'bar')
            );
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
            resetLogSpies();

            // 11th listener triggers info
            addListeners(1);
            expect(bus.getListenersFor('bar').size).toEqual(11);
            expect(logger.info).toHaveBeenCalledWith(
              StrongbusLogMessages.infoThresholdExceeded('Foo Bus', 10, 11, 'bar')
            );
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
            resetLogSpies();

            // 12th listener triggers no logging
            addListeners(1);
            expect(bus.getListenersFor('bar').size).toEqual(12);
            expect(logger.info).not.toHaveBeenCalled();
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();

            addListeners(7);
            expect(bus.getListenersFor('bar').size).toEqual(19);
            expect(logger.info).not.toHaveBeenCalled();
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();

            // multiple of info threshold
            addListeners(1);
            expect(bus.getListenersFor('bar').size).toEqual(20);
            expect(logger.info).toHaveBeenCalledWith(
              StrongbusLogMessages.infoThresholdExceeded('Foo Bus', 10, 20, 'bar')
            );
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
            resetLogSpies();

            addListeners(5);
            // 25th triggers info about reaching threshold
            expect(bus.getListenersFor('bar').size).toEqual(25);
            expect(logger.info).toHaveBeenCalledWith(
              StrongbusLogMessages.warnThresholdReached('Foo Bus', 25, 'bar')
            );
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
            resetLogSpies();

            addListeners(1);
            // 26th triggers warning
            expect(bus.getListenersFor('bar').size).toEqual(26);
            expect(logger.info).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
              StrongbusLogMessages.warnThresholdExceeded('Foo Bus', 25, 26, 'bar')
            );
            expect(logger.error).not.toHaveBeenCalled();
            resetLogSpies();

            addListeners(4);
            // 30th triggers warning (as multiple of info threshold, but over warning limit)
            expect(bus.getListenersFor('bar').size).toEqual(30);
            expect(logger.info).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
              StrongbusLogMessages.warnThresholdExceeded('Foo Bus', 25, 30, 'bar')
            );
            expect(logger.error).not.toHaveBeenCalled();
            resetLogSpies();

            addListeners(20);
            // 40th and 50th trigger warnings
            expect(bus.getListenersFor('bar').size).toEqual(50);
            expect(logger.info).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledTimes(2);
            expect(logger.error).not.toHaveBeenCalled();
            resetLogSpies();

            addListeners(10);
            // 60th triggers info about reaching threshold
            expect(bus.getListenersFor('bar').size).toEqual(60);
            expect(logger.info).toHaveBeenCalledWith(
              StrongbusLogMessages.errorThresholdReached('Foo Bus', 60, 'bar')
            );
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
            resetLogSpies();

            addListeners(1);
            // 61st triggers an error
            expect(bus.getListenersFor('bar').size).toEqual(61);
            expect(logger.info).not.toHaveBeenCalled();
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).toHaveBeenCalledWith(
              StrongbusLogMessages.errorThresholdExceeded('Foo Bus', 60, 61, 'bar')
            );
            resetLogSpies();

            addListeners(9);
            // 70th triggers error (as a multiple of info threshold, but over error limit)
            expect(bus.getListenersFor('bar').size).toEqual(70);
            expect(logger.info).not.toHaveBeenCalled();
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.error).toHaveBeenCalledWith(
              StrongbusLogMessages.errorThresholdExceeded('Foo Bus', 60, 70, 'bar')
            );
          });
        });

        describe('given `options.verbose=true`', () => {
          it('logs each time a listener is added', () => {
            bus = new Strongbus.Bus<TestEventMap>({
              logger: provider,
              verbose: true,
              thresholds: {
                info: 10,
                warn: 20,
                error: 30
              }
            });
            // no logging up to the threshold
            addListeners(10);
            expect(logger.info).withContext('at info threshold').not.toHaveBeenCalled();
            expect(logger.warn).withContext('at info threshold').not.toHaveBeenCalled();
            expect(logger.error).withContext('at info threshold').not.toHaveBeenCalled();

            // 11th listener triggers info
            addListeners(1);
            expect(bus.getListenersFor('bar').size).toEqual(11);
            expect(logger.info).withContext('crossed info threshold').toHaveBeenCalledTimes(1);
            expect(logger.warn).withContext('crossed info threshold').not.toHaveBeenCalled();
            expect(logger.error).withContext('crossed info threshold').not.toHaveBeenCalled();

            // 20th listener does not trigger warn
            addListeners(9);
            expect(logger.info).withContext('at warn threshold').toHaveBeenCalledTimes(10);
            expect(logger.warn).withContext('at warn threshold').not.toHaveBeenCalled();
            expect(logger.error).withContext('at warn threshold').not.toHaveBeenCalled();

            // 21st listener triggers warn
            addListeners(1);
            expect(logger.info).withContext('crossed warn threshold').toHaveBeenCalledTimes(10);
            expect(logger.warn).withContext('crossed warn threshold').toHaveBeenCalledTimes(1);
            expect(logger.error).withContext('crossed warn threshold').not.toHaveBeenCalled();

            // 30th listener does not trigger warn
            addListeners(9);
            expect(logger.info).withContext('at error threshold').toHaveBeenCalledTimes(10);
            expect(logger.warn).withContext('at error threshold').toHaveBeenCalledTimes(10);
            expect(logger.error).withContext('at error threshold').not.toHaveBeenCalled();

            // 31st listener triggers error
            addListeners(1);
            expect(logger.info).withContext('crossed error threshold').toHaveBeenCalledTimes(10);
            expect(logger.warn).withContext('crossed error threshold').toHaveBeenCalledTimes(10);
            expect(logger.error).withContext('crossed error threshold').toHaveBeenCalledTimes(1);
          });

          it('logs at the highest severity that passes the threshold', () => {
            bus = new Strongbus.Bus<TestEventMap>({
              logger: provider,
              verbose: true,
              thresholds: {
                // only warn-level specified, info is at default of 100
                warn: 20
              }
            });

            addListeners(21);
            expect(logger.info).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledTimes(1);
            expect(logger.error).not.toHaveBeenCalled();
          });
        });
      });

      describe('when a listener is removed', () => {
        describe('and the listener count for an event drops below a threshold', () => {
          it('logs an info message', () => {
            bus = new Strongbus.Bus<TestEventMap>({
              logger: provider,
              thresholds: {
                info: 10,
                warn: 25,
                error: 60
              }
            });

            const unsubs = addListeners(70);
            logger.info.calls.reset();

            over(unsubs.splice(60))();
            expect(bus.getListenersFor('bar').size).toEqual(60);
            expect(logger.info).not.toHaveBeenCalled();

            over(unsubs.splice(59))();
            expect(bus.getListenersFor('bar').size).toEqual(59);
            // logs crossing the error threshold
            expect(logger.info).toHaveBeenCalledTimes(1);

            over(unsubs.splice(25))();
            expect(bus.getListenersFor('bar').size).toEqual(25);
            expect(logger.info).toHaveBeenCalledTimes(1);

            over(unsubs.splice(24))();
            expect(bus.getListenersFor('bar').size).toEqual(24);
            // logs crossing the warning threshold
            expect(logger.info).toHaveBeenCalledTimes(2);

            over(unsubs.splice(10))();
            expect(bus.getListenersFor('bar').size).toEqual(10);
            expect(logger.info).toHaveBeenCalledTimes(2);

            over(unsubs.splice(9))();
            expect(bus.getListenersFor('bar').size).toEqual(9);
            // logs crossing the info threshold
            expect(logger.info).toHaveBeenCalledTimes(3);

            over(unsubs)();
            expect(bus.getListenersFor('bar').size).toBe(0);
            expect(logger.info).toHaveBeenCalledTimes(3);
          });
        });
      });
    }

    describe('given an upstream bus piped into a downstream bus', () => {
      let upstreamLogger: jasmine.SpyObj<Logger>;
      let downstreamLogger: jasmine.SpyObj<Logger>;

      function createLogger(): jasmine.SpyObj<Logger> {
        return jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
      }

      function expectNoLogs(logger: jasmine.SpyObj<Logger>, context: string): void {
        expect(logger.info).withContext(context).not.toHaveBeenCalled();
        expect(logger.warn).withContext(context).not.toHaveBeenCalled();
        expect(logger.error).withContext(context).not.toHaveBeenCalled();
      }

      function addListeners(target: Strongbus.Bus<TestEventMap>, n: number): Strongbus.Subscription[] {
        const subs = new Array(n);
        for(let i = 0; i < n; i++) {
          subs[i] = target.on('bar', () => true);
        }
        return subs;
      }

      beforeEach(() => {
        upstreamLogger = createLogger();
        downstreamLogger = createLogger();
      });

      describe('and the downstream bus disables leak detection', () => {
        let upstream: Strongbus.Bus<TestEventMap>;
        let downstream: Strongbus.Bus<TestEventMap>;

        beforeEach(() => {
          upstream = new Strongbus.Bus<TestEventMap>({
            name: 'Upstream',
            logger: upstreamLogger,
            leakDetection: {thresholds: {info: 2, warn: 3, error: 4}}
          });
          downstream = new Strongbus.Bus<TestEventMap>({
            name: 'Downstream',
            logger: downstreamLogger,
            leakDetection: false
          });
          upstream.pipe(downstream);
        });

        it('does not log on the upstream bus when downstream listeners exceed its thresholds', () => {
          addListeners(downstream, 10);

          expect(upstream.getListenerCountFor('bar')).toBe(10);
          expectNoLogs(upstreamLogger, 'upstream');
          expectNoLogs(downstreamLogger, 'downstream');
        });

        it('does not log on the upstream bus when downstream listeners are removed', () => {
          const subs = addListeners(downstream, 10);
          over(subs)();

          expect(upstream.getListenerCountFor('bar')).toBe(0);
          expectNoLogs(upstreamLogger, 'upstream');
        });

        it('compares only own listeners against the upstream bus\'s thresholds', () => {
          addListeners(downstream, 10);
          addListeners(upstream, 2);

          expect(upstream.getListenerCountFor('bar')).toBe(12);
          expect(upstreamLogger.info).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.infoThresholdReached('Upstream Bus', 2, 'bar')
          );
          expect(upstreamLogger.warn).not.toHaveBeenCalled();
          expect(upstreamLogger.error).not.toHaveBeenCalled();
        });
      });

      it('does not count pipe edges as upstream listeners by default', () => {
        const upstream = new Strongbus.Bus<TestEventMap>({
          name: 'Upstream',
          logger: upstreamLogger,
          leakDetection: {thresholds: {info: 2, warn: 3, error: 4}}
        });
        for(let i = 0; i < 5; i++) {
          const downstream = new Strongbus.Bus<TestEventMap>({leakDetection: false});
          upstream.pipe(downstream);
          downstream.on('bar', () => true);
        }

        expect(upstream.getListenerCountFor('bar')).toBe(5);
        expectNoLogs(upstreamLogger, 'upstream');
      });

      it('applies the downstream bus\'s thresholds to its own listeners', () => {
        const upstream = new Strongbus.Bus<TestEventMap>({
          name: 'Upstream',
          logger: upstreamLogger,
          leakDetection: false
        });
        const downstream = new Strongbus.Bus<TestEventMap>({
          name: 'Downstream',
          logger: downstreamLogger,
          leakDetection: {thresholds: {info: 2}}
        });
        upstream.pipe(downstream);

        addListeners(downstream, 2);

        expect(downstreamLogger.info).toHaveBeenCalledOnceWith(
          StrongbusLogMessages.infoThresholdReached('Downstream Bus', 2, 'bar')
        );
        expectNoLogs(upstreamLogger, 'upstream');
      });

      describe('and the upstream bus sets `leakDetection.downstreamPipes=true`', () => {
        const thresholds = {info: 2, warn: 3, error: 4};
        let upstream: Strongbus.Bus<TestEventMap>;

        function pipeInto(n: number, options?: Strongbus.SubscribeOptions): Strongbus.Bus<TestEventMap>[] {
          return Array.from({length: n}, () => upstream.pipe(new Strongbus.Bus<TestEventMap>(), options));
        }

        beforeEach(() => {
          upstream = new Strongbus.Bus<TestEventMap>({
            name: 'Upstream',
            logger: upstreamLogger,
            leakDetection: {thresholds, downstreamPipes: true}
          });
        });

        it('counts pipe edges against the listener thresholds', () => {
          pipeInto(2);
          expect(upstreamLogger.info).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.infoThresholdReached('Upstream Bus', 2, DOWNSTREAM_PIPES)
          );
        });

        it('counts pipe edges separately from taps', () => {
          upstream.tap(() => undefined);
          pipeInto(1);
          expectNoLogs(upstreamLogger, 'one tap and one pipe edge');

          upstream.tap(() => undefined);
          expect(upstreamLogger.info).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.infoThresholdReached('Upstream Bus', 2, '*')
          );
          upstreamLogger.info.calls.reset();

          pipeInto(1);
          expect(upstreamLogger.info).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.infoThresholdReached('Upstream Bus', 2, DOWNSTREAM_PIPES)
          );
        });

        it('counts incognito pipe edges', () => {
          pipeInto(2, {incognito: true});
          expect(upstreamLogger.info).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.infoThresholdReached('Upstream Bus', 2, DOWNSTREAM_PIPES)
          );
        });

        it('does not count a repeated pipe to the same bus', () => {
          const [downstream] = pipeInto(1);
          upstream.pipe(downstream);
          expectNoLogs(upstreamLogger, 'upstream');
        });

        it('logs when unpiping drops the count below a threshold', () => {
          const [downstream] = pipeInto(3);
          upstreamLogger.info.calls.reset();

          upstream.unpipe(downstream);
          expect(upstreamLogger.info).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.memoryPressureReducedBelowWarnThreshold('Upstream Bus', thresholds, 2, DOWNSTREAM_PIPES)
          );
        });

        it('still does not count listeners on the downstream bus', () => {
          const [downstream] = pipeInto(1);
          addListeners(downstream, 10);
          expectNoLogs(upstreamLogger, 'upstream');
        });
      });

      describe('and the upstream bus sets `leakDetection.downstreamPipes={thresholds}`', () => {
        let upstream: Strongbus.Bus<TestEventMap>;

        function pipeInto(n: number): void {
          for(let i = 0; i < n; i++) {
            upstream.pipe(new Strongbus.Bus<TestEventMap>());
          }
        }

        it('counts pipe edges against the pipe edge thresholds', () => {
          upstream = new Strongbus.Bus<TestEventMap>({
            name: 'Upstream',
            logger: upstreamLogger,
            leakDetection: {thresholds: {info: 2}, downstreamPipes: {thresholds: {info: 10}}}
          });
          upstream.tap(() => undefined);
          pipeInto(9);
          expectNoLogs(upstreamLogger, 'below pipe edge info threshold');

          pipeInto(1);
          expect(upstreamLogger.info).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.infoThresholdReached('Upstream Bus', 10, DOWNSTREAM_PIPES)
          );
        });

        it('falls back to the listener thresholds for unset keys', () => {
          upstream = new Strongbus.Bus<TestEventMap>({
            name: 'Upstream',
            logger: upstreamLogger,
            leakDetection: {thresholds: {warn: 3}, downstreamPipes: {thresholds: {info: 2}}}
          });
          pipeInto(4);
          expect(upstreamLogger.warn).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.warnThresholdExceeded('Upstream Bus', 3, 4, DOWNSTREAM_PIPES)
          );
        });
      });
    });

    describe('given `options.leakDetection=false`', () => {
      it('does not log as listeners are added past the default thresholds or removed', () => {
        const logger: jasmine.SpyObj<Logger> = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
        bus = new Strongbus.Bus<TestEventMap>({logger, leakDetection: false});

        const subs: Strongbus.Subscription[] = [];
        for(let i = 0; i < 501; i++) {
          subs.push(bus.on('bar', () => true));
        }
        over(subs)();

        expect(logger.info).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
      });
    });

  });

  describe('#emit', () => {
    describe('given an event is mapped to a void payload', () => {
      it('can be called with only the event argument', () => {
        bus.emit('quo'); // not passing second arg, no type error;
      });

      it('can be called with a second argument of `null`', () => {
        bus.emit('quo', null); // no type error;
      });

      it('can be called with a second argument of `undefined`', () => {
        bus.emit('quo', undefined); // no type error;
      });

      it('can be called with a second argument of `void(0)`', () => {
        bus.emit('quo', void(0)); // no type error;
      });

      it('cannot be called with any other second argument', () => {
        // uncomment following lines and observe type error
        // bus.emit('quo', false); // not passing second arg, no type error;
        // bus.emit('quo', 0); // not passing second arg, no type error;
      });
    });

    describe('given an event is mapped to a non-void payload', () => {
      it('must be called with a payload argument', () => {
        bus.emit('foo', 'eagle'); // attempt to remove the second arg, and observe a type error
      });
    });

    describe('return value', () => {
      it('returns false when the event has no listeners', () => {
        expect(bus.emit('foo', 'eagle')).toBeFalse();
      });

      it('returns true when an own listener handles the event', () => {
        bus.on('foo', singleEventHandler);
        expect(bus.emit('foo', 'eagle')).toBeTrue();
      });

      it('returns true when only a wildcard (tap) listener handles the event', () => {
        bus.tap(eventSink);
        expect(bus.emit('foo', 'eagle')).toBeTrue();
      });

      it('returns true when only a downstream handles the event', () => {
        const downstream = new Strongbus.Bus<TestEventMap>();
        downstream.on('foo', singleEventHandler);
        bus.pipe(downstream);

        expect(bus.emit('foo', 'eagle')).toBeTrue();
        expect(singleEventHandler).toHaveBeenCalledWith('eagle');
      });

      it('returns false when a downstream exists but has no listener for the event', () => {
        const downstream = new Strongbus.Bus<TestEventMap>();
        downstream.on('bar', singleEventHandler);
        bus.pipe(downstream);

        expect(bus.emit('foo', 'eagle')).toBeFalse();
      });
    });

    describe('given handlers change while an event is being emitted', () => {
      it('does not call a handler added during the emit until the next emit', () => {
        const added = jasmine.createSpy('added');
        let addedOnce = false;
        bus.on('foo', () => {
          if(!addedOnce) {
            addedOnce = true;
            bus.on('foo', added);
          }
        });

        bus.emit('foo', 'x');
        expect(added).not.toHaveBeenCalled();

        bus.emit('foo', 'y');
        expect(added).toHaveBeenCalledTimes(1);
      });

      it('skips a handler removed during the emit before it is reached', () => {
        const later = jasmine.createSpy('later');
        let removeLater: Strongbus.Subscription;
        bus.on('foo', () => removeLater());
        removeLater = bus.on('foo', later);

        bus.emit('foo', 'x');

        expect(later).not.toHaveBeenCalled();
        expect(bus.getListenerCountFor('foo')).toBe(1);
      });

      it('keeps a handler added mid-emit out of the emit after a nested emit of the same event has finished', () => {
        const added = jasmine.createSpy('added');
        const second = jasmine.createSpy('second');
        let reentered = false;
        bus.on('foo', () => {
          if(!reentered) {
            reentered = true;
            bus.emit('foo', 'inner');
            bus.on('foo', added);
          }
        });
        bus.on('foo', second);

        bus.emit('foo', 'outer');
        expect(added).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(2);

        bus.emit('foo', 'next');
        expect(added).toHaveBeenCalledOnceWith('next');
      });
    });
  });

  describe('#on', () => {
    it('subscribes handler to an event as a key of its typemap', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      bus.on('foo', handleFoo);

      bus.emit('foo', 'elephant');

      expect(handleFoo).toHaveBeenCalledWith('elephant');
    });

    it('does not invoke subscribers added during callbacks', async () => {
      const barSpy = jasmine.createSpy();
      bus.on('bar', () => {
        bus.on('bar', barSpy);
      });
      bus.emit('bar', true);

      expect(barSpy).not.toHaveBeenCalled();
    });

    it('does not get events once the subscription has been released', () => {
      const barSpy = jasmine.createSpy();
      const sub = bus.on('bar', barSpy);

      sub();
      bus.emit('bar', true);
      expect(barSpy).not.toHaveBeenCalled();
    });

    it('returns the same Subscription for a duplicate on with the same handler', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      const onWillAdd = jasmine.createSpy('willAddListener');
      const onDidAdd = jasmine.createSpy('didAddListener');
      const onWillRemove = jasmine.createSpy('willRemoveListener');
      const onDidRemove = jasmine.createSpy('didRemoveListener');
      const onWillIdle = jasmine.createSpy('willIdle');
      const onIdle = jasmine.createSpy('idle');
      bus.hook('willAddListener', onWillAdd);
      bus.hook('didAddListener', onDidAdd);
      bus.hook('willRemoveListener', onWillRemove);
      bus.hook('didRemoveListener', onDidRemove);
      bus.hook('willIdle', onWillIdle);
      bus.hook('idle', onIdle);

      const sub1 = bus.on('foo', handleFoo);
      expect(onWillAdd).toHaveBeenCalledTimes(1);
      expect(onDidAdd).toHaveBeenCalledTimes(1);

      const sub2 = bus.on('foo', handleFoo);
      expect(sub1).toBe(sub2);
      expect(onWillAdd).toHaveBeenCalledTimes(1);
      expect(onDidAdd).toHaveBeenCalledTimes(1);

      bus.emit('foo', 'elephant');
      expect(handleFoo).toHaveBeenCalledTimes(1);

      sub1();
      expect(bus.hasListeners()).toBeFalse();
      expect(handleFoo).toHaveBeenCalledTimes(1);
      expect(onWillRemove).toHaveBeenCalledTimes(1);
      expect(onDidRemove).toHaveBeenCalledTimes(1);
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);

      onWillRemove.calls.reset();
      onDidRemove.calls.reset();
      onWillIdle.calls.reset();
      onIdle.calls.reset();

      sub2();
      expect(onWillRemove).not.toHaveBeenCalled();
      expect(onDidRemove).not.toHaveBeenCalled();
      expect(onWillIdle).not.toHaveBeenCalled();
      expect(onIdle).not.toHaveBeenCalled();
    });

    describe('returns a Subscription', () => {
      it('which can be disposed by direct invocation', () => {
        const unsub = bus.on('foo', () => { return; });
        expect(bus.hasListeners()).toBeTruthy();

        unsub();
        expect(bus.hasListeners()).toBeFalsy();
      });

      it('which can be disposed by calling .unsubscribe on the Subscription reference', () => {
        const unsub2 = bus.on('foo', () => { return; });
        expect(bus.hasListeners()).toBeTruthy();

        unsub2.unsubscribe();
        expect(bus.hasListeners()).toBeFalsy();
      });
    });
  });

  describe('#off', () => {
    it('removes a handler previously registered with on', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      bus.on('foo', handleFoo);

      bus.off('foo', handleFoo);
      bus.emit('foo', 'elephant');

      expect(handleFoo).not.toHaveBeenCalled();
      expect(bus.hasListeners()).toBeFalsy();
    });

    it('is a no-op when the handler is not registered', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;

      expect(() => bus.off('foo', handleFoo)).not.toThrow();
      expect(bus.hasListeners()).toBeFalsy();
    });

    it('is idempotent', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      bus.on('foo', handleFoo);

      bus.off('foo', handleFoo);
      expect(() => bus.off('foo', handleFoo)).not.toThrow();
      expect(bus.hasListeners()).toBeFalsy();
    });

    it('makes a previously returned Subscription a no-op', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      const sub = bus.on('foo', handleFoo);

      bus.off('foo', handleFoo);
      expect(() => sub()).not.toThrow();
      expect(bus.hasListeners()).toBeFalsy();
    });

    it('does not remove other handlers on the same event', () => {
      const handleA = jasmine.createSpy('handleA') as (fooPayload: string) => void;
      const handleB = jasmine.createSpy('handleB') as (fooPayload: string) => void;
      bus.on('foo', handleA);
      bus.on('foo', handleB);

      bus.off('foo', handleA);
      bus.emit('foo', 'elephant');

      expect(handleA).not.toHaveBeenCalled();
      expect(handleB).toHaveBeenCalledWith('elephant');
    });

    it('does not remove the same handler registered on a different event', () => {
      const handle = jasmine.createSpy('handle');
      bus.on('foo', handle as (fooPayload: string) => void);
      bus.on('bar', handle as (barPayload: boolean) => void);

      bus.off('foo', handle as (fooPayload: string) => void);
      bus.emit('foo', 'elephant');
      bus.emit('bar', true);

      expect(handle).toHaveBeenCalledTimes(1);
      expect(handle).toHaveBeenCalledWith(true);
    });

    it('returns void', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      bus.on('foo', handleFoo);

      expect(bus.off('foo', handleFoo)).toBeUndefined();
    });

    it('raises the same remove lifecycle hooks as unsubscribing', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      bus.on('foo', handleFoo);

      const order: string[] = [];
      bus.hook('willRemoveListener', (event) => order.push(`willRemove:${event}`));
      bus.hook('didRemoveListener', (event) => order.push(`didRemove:${event}`));
      bus.hook('willIdle', () => order.push('willIdle'));
      bus.hook('idle', () => order.push('idle'));

      bus.off('foo', handleFoo);

      expect(order).toEqual([
        'willIdle',
        'willRemove:foo',
        'didRemove:foo',
        'idle'
      ]);
    });
  });

  describe('options.duplicateSubscriptionStrategy', () => {
    it('defaults to collapse + warn', () => {
      const options: Strongbus.Options = (bus as any).options;
      expect(options.duplicateSubscriptionStrategy).toEqual({
        observability: 'collapse',
        invocation: 'collapse',
        disposal: 'collapse',
        logLevel: 'warn'
      });
    });

    it('exposes EventEmitter, EventTarget, and SharedHandler presets', () => {
      expect(Strongbus.DuplicateSubscriptionStrategy.EventEmitter).toEqual({
        observability: 'stack',
        invocation: 'stack',
        disposal: 'stack',
        logLevel: 'never'
      });
      expect(Strongbus.DuplicateSubscriptionStrategy.EventTarget).toEqual({
        observability: 'collapse',
        invocation: 'collapse',
        disposal: 'collapse',
        logLevel: 'never'
      });
      expect(Strongbus.DuplicateSubscriptionStrategy.SharedHandler).toEqual({
        observability: 'stack',
        invocation: 'collapse',
        disposal: 'stack',
        logLevel: 'never'
      });
    });

    describe('default collapse + warn', () => {
      it('warns on duplicate on and keeps collapsed behavior', () => {
        const warn = jasmine.createSpy('warn');
        bus = new Strongbus.Bus<TestEventMap>({
          logger: {info: () => undefined, warn, error: () => undefined, debug: () => undefined}
        });
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;

        const sub1 = bus.on('foo', handleFoo);
        const sub2 = bus.on('foo', handleFoo);

        expect(sub1).toBe(sub2);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.calls.mostRecent().args[0].message).toContain('duplicate on');

        bus.emit('foo', 'x');
        expect(handleFoo).toHaveBeenCalledTimes(1);
        expect(bus.getListenerCountFor('foo')).toBe(1);
      });
    });

    describe('SharedHandler preset', () => {
      beforeEach(() => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.SharedHandler
        });
      });

      it('invokes once while allowing independent dispose', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
        const a = bus.on('foo', handleFoo);
        const b = bus.on('foo', handleFoo);

        expect(a).not.toBe(b);
        expect(bus.getListenerCountFor('foo')).toBe(2);

        bus.emit('foo', 'x');
        expect(handleFoo).toHaveBeenCalledTimes(1);

        a();
        expect(bus.getListenerCountFor('foo')).toBe(1);
        bus.emit('foo', 'y');
        expect(handleFoo).toHaveBeenCalledTimes(2);

        b();
        expect(bus.hasListeners()).toBeFalse();
      });

      it('off pops the oldest SharedHandler frame (head of stack)', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
        const first = bus.on('foo', handleFoo);
        const second = bus.on('foo', handleFoo);

        bus.off('foo', handleFoo);
        expect(bus.getListenerCountFor('foo')).toBe(1);

        first();
        expect(bus.getListenerCountFor('foo')).toBe(1);
        bus.emit('foo', 'z');
        expect(handleFoo).toHaveBeenCalledTimes(1);

        second();
        expect(bus.hasListeners()).toBeFalse();
      });
    });

    describe('EventEmitter preset', () => {
      beforeEach(() => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventEmitter
        });
      });

      it('stacks observability, invocation, and disposal', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
        const a = bus.on('foo', handleFoo);
        const b = bus.on('foo', handleFoo);

        expect(a).not.toBe(b);
        expect(bus.getListenerCountFor('foo')).toBe(2);

        bus.emit('foo', 'x');
        expect(handleFoo).toHaveBeenCalledTimes(2);

        a();
        expect(bus.getListenerCountFor('foo')).toBe(1);
        bus.emit('foo', 'y');
        expect(handleFoo).toHaveBeenCalledTimes(3);
      });

      it('off pops the oldest stacked registration (head of stack)', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
        const first = bus.on('foo', handleFoo);
        const second = bus.on('foo', handleFoo);

        bus.off('foo', handleFoo);
        expect(bus.getListenerCountFor('foo')).toBe(1);

        first();
        expect(bus.getListenerCountFor('foo')).toBe(1);
        bus.emit('foo', 'y');
        expect(handleFoo).toHaveBeenCalledTimes(1);

        second();
        expect(bus.hasListeners()).toBeFalse();
      });
    });

    describe('EventTarget preset', () => {
      beforeEach(() => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventTarget
        });
      });

      it('collapses duplicate on without logging', () => {
        const warn = jasmine.createSpy('warn');
        const info = jasmine.createSpy('info');
        const error = jasmine.createSpy('error');
        const debug = jasmine.createSpy('debug');
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventTarget,
          logger: {info, warn, error, debug}
        });
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;

        const sub1 = bus.on('foo', handleFoo);
        const sub2 = bus.on('foo', handleFoo);

        expect(sub1).toBe(sub2);
        expect(warn).not.toHaveBeenCalled();
        expect(info).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(debug).not.toHaveBeenCalled();
        expect(bus.getListenerCountFor('foo')).toBe(1);

        bus.emit('foo', 'x');
        expect(handleFoo).toHaveBeenCalledTimes(1);

        sub1();
        expect(bus.hasListeners()).toBeFalse();
        sub2();
        expect(bus.hasListeners()).toBeFalse();
      });

      it('off clears the collapsed registration', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
        bus.on('foo', handleFoo);
        bus.on('foo', handleFoo);

        bus.off('foo', handleFoo);
        expect(bus.hasListeners()).toBeFalse();
        bus.emit('foo', 'x');
        expect(handleFoo).not.toHaveBeenCalled();
      });
    });

    describe('once kind isolation', () => {
      it('does not clear on when disposing once for the same handler', () => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventTarget
        });
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
        bus.on('foo', handleFoo);
        const onceSub = bus.once('foo', handleFoo);

        onceSub();
        bus.emit('foo', 'still-on');
        expect(handleFoo).toHaveBeenCalledWith('still-on');
      });

      it('does not clear once when off removes on for the same handler', () => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventTarget
        });
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
        bus.on('foo', handleFoo);
        bus.once('foo', handleFoo);

        bus.off('foo', handleFoo);
        bus.emit('foo', 'once-only');
        expect(handleFoo).toHaveBeenCalledTimes(1);
        expect(handleFoo).toHaveBeenCalledWith('once-only');
        expect(bus.hasListeners()).toBeFalse();
      });

      it('honors invocation stack across duplicate once registrations', () => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: {
            observability: 'collapse',
            invocation: 'stack',
            disposal: 'collapse',
            logLevel: 'never'
          }
        });
        const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
        const a = bus.once('foo', handleFoo);
        const b = bus.once('foo', handleFoo);
        expect(a).not.toBe(b);

        bus.emit('foo', 'x');
        expect(handleFoo).toHaveBeenCalledTimes(2);
        expect(bus.hasListeners()).toBeFalse();
      });
    });

    describe('any event-set identity', () => {
      it('treats order-independent event sets as the same listenable', () => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventTarget
        });
        const sink = jasmine.createSpy('sink');
        const a = bus.any(['foo', 'bar'], sink);
        const b = bus.any(['bar', 'foo'], sink);
        expect(a).toBe(b);

        bus.emit('foo', 'x');
        expect(sink).toHaveBeenCalledTimes(1);
      });
    });

    describe('stacking registrations of one handler', () => {
      beforeEach(() => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventEmitter
        });
      });

      it('invokes only the stacked handler multiple times when other handlers share the event', () => {
        const stacked = jasmine.createSpy('stacked');
        const other = jasmine.createSpy('other');
        bus.on('foo', other);
        bus.on('foo', stacked);
        bus.on('foo', stacked);
        bus.on('bar', stacked);

        bus.emit('foo', 'x');

        expect(stacked).toHaveBeenCalledTimes(2);
        expect(other).toHaveBeenCalledTimes(1);
      });

      it('keeps a handler registered under another event unaffected by stacking on this one', () => {
        const handler = jasmine.createSpy('handler');
        bus.on('foo', handler);
        bus.on('foo', handler);
        bus.on('bar', handler);

        bus.emit('bar', true);

        expect(handler).toHaveBeenCalledTimes(1);
      });

      it('releases one stacked `on` registration per unsubscribe and then the listener', () => {
        const handler = jasmine.createSpy('handler');
        const first = bus.on('foo', handler);
        const second = bus.on('foo', handler);
        expect(bus.getListenerCount()).toBe(2);

        first();
        expect(bus.getListenerCount()).toBe(1);
        bus.emit('foo', 'x');
        expect(handler).toHaveBeenCalledTimes(1);

        second();
        expect(bus.hasListeners()).toBeFalse();
        bus.emit('foo', 'x');
        expect(handler).toHaveBeenCalledTimes(1);
      });

      it('releases stacked `tap` registrations one at a time', () => {
        const handler = jasmine.createSpy('handler');
        const first = bus.tap(handler);
        const second = bus.tap(handler);
        expect(bus.getListenerCount()).toBe(2);

        first();
        expect(bus.getListenerCount()).toBe(1);
        bus.emit('foo', 'x');
        expect(handler).toHaveBeenCalledTimes(1);

        second();
        expect(bus.hasListeners()).toBeFalse();
      });

      it('releases stacked `any` registrations one at a time', () => {
        const handler = jasmine.createSpy('handler');
        const first = bus.any(['foo', 'bar'], handler);
        const second = bus.any(['foo', 'bar'], handler);
        expect(bus.getListenerCount()).toBe(4);

        first();
        expect(bus.getListenerCount()).toBe(2);
        bus.emit('foo', 'x');
        expect(handler).toHaveBeenCalledTimes(1);

        second();
        expect(bus.hasListeners()).toBeFalse();
      });

      it('fires removal lifecycle hooks for visible registrations only', () => {
        const didRemove = jasmine.createSpy('didRemove');
        bus.hook('didRemoveListener', didRemove);

        const visible = bus.tap(() => null);
        const hidden = bus.tap(() => null, {incognito: true});
        const stackedAny = bus.any(['foo', 'bar'], () => null);
        didRemove.calls.reset();

        hidden();
        expect(didRemove).not.toHaveBeenCalled();

        visible();
        expect(didRemove).toHaveBeenCalledTimes(1);

        stackedAny();
        expect(didRemove).toHaveBeenCalledTimes(3);
      });
    });
  });

  describe('introspection views', () => {
    it('reflect listeners added and removed after the first introspection call', () => {
      expect(bus.hasListeners()).toBeFalse();
      expect(bus.getListenerCount({scope: Strongbus.ListenerScope.OWN})).toBe(0);

      const sub = bus.on('foo', () => null);
      expect(bus.hasListeners()).toBeTrue();
      expect(bus.getListenerCount({scope: Strongbus.ListenerScope.OWN})).toBe(1);

      sub();
      expect(bus.hasListeners()).toBeFalse();
    });

    it('answers each scope and incognito mode independently', () => {
      const downstream = new Strongbus.Bus<TestEventMap>();
      downstream.on('bar', () => null);
      bus.pipe(downstream);
      bus.on('foo', () => null);
      bus.on('baz', () => null, {incognito: true});

      expect(bus.getListenerCount({scope: Strongbus.ListenerScope.OWN})).toBe(1);
      expect(bus.getListenerCount({scope: Strongbus.ListenerScope.OWN, includeIncognito: true})).toBe(2);
      expect(bus.getListenerCount({scope: Strongbus.ListenerScope.DOWNSTREAM})).toBe(1);
      expect(bus.getListenerCount()).toBe(2);
      expect(bus.getListenerCount({includeIncognito: true})).toBe(3);
    });
  });

  describe('a handler subscribed to many events', () => {
    const EVENT_COUNT = 40;
    let looseBus: Strongbus.Bus<Record<string, number>>;
    let events: string[];

    beforeEach(() => {
      looseBus = new Strongbus.Bus<Record<string, number>>();
      events = Array.from({length: EVENT_COUNT}, (_, i) => `event${i}`);
    });

    it('receives each event it subscribed to, once', () => {
      events.forEach((e) => looseBus.on(e, singleEventHandler));

      events.forEach((e, i) => looseBus.emit(e, i));

      expect(singleEventHandler).toHaveBeenCalledTimes(EVENT_COUNT);
      expect(singleEventHandler.calls.argsFor(EVENT_COUNT - 1)).toEqual([EVENT_COUNT - 1]);
    });

    it('is removed from one event without touching the others', () => {
      events.forEach((e) => looseBus.on(e, singleEventHandler));

      looseBus.off(events[20], singleEventHandler);

      expect(looseBus.hasListenersFor(events[20])).toBeFalse();
      expect(looseBus.getListenerCount()).toBe(EVENT_COUNT - 1);
    });

    it('is removed from every event in any order', () => {
      events.forEach((e) => looseBus.on(e, singleEventHandler));

      events.slice().reverse().forEach((e) => looseBus.off(e, singleEventHandler));

      expect(looseBus.hasListeners()).toBeFalse();
      expect(looseBus.getEventCount()).toBe(0);
    });

    it('can subscribe again after being removed from everything', () => {
      events.forEach((e) => looseBus.on(e, singleEventHandler));
      events.forEach((e) => looseBus.off(e, singleEventHandler));

      looseBus.on(events[0], singleEventHandler);
      looseBus.emit(events[0], 1);

      expect(singleEventHandler).toHaveBeenCalledTimes(1);
      expect(looseBus.getListenerCount()).toBe(1);
    });

    it('keeps an `on` and a `once` of the same event independent', () => {
      events.forEach((e) => looseBus.on(e, singleEventHandler));
      events.forEach((e) => looseBus.once(e, singleEventHandler));

      looseBus.emit(events[3], 1);
      looseBus.emit(events[3], 1);

      expect(singleEventHandler).toHaveBeenCalledTimes(3);
      expect(looseBus.getListenerCountFor(events[3])).toBe(1);
    });

    it('collapses a duplicate `on` of an event it already has', () => {
      events.forEach((e) => looseBus.on(e, singleEventHandler));
      const again = looseBus.on(events[EVENT_COUNT - 1], singleEventHandler);

      looseBus.emit(events[EVENT_COUNT - 1], 1);
      again();

      expect(singleEventHandler).toHaveBeenCalledTimes(1);
      expect(looseBus.hasListenersFor(events[EVENT_COUNT - 1])).toBeFalse();
    });

    it('stacks duplicates per event under the stacking strategy', () => {
      looseBus = new Strongbus.Bus<Record<string, number>>({
        duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventEmitter
      });
      events.forEach((e) => looseBus.on(e, singleEventHandler));
      looseBus.on(events[5], singleEventHandler);

      looseBus.emit(events[5], 1);
      looseBus.emit(events[6], 1);

      expect(singleEventHandler).toHaveBeenCalledTimes(3);
      expect(looseBus.getListenerCountFor(events[5])).toBe(2);
    });

    it('is released in the order it subscribed by `clear`', () => {
      const released: string[] = [];
      looseBus.hook('didRemoveListener', (e) => released.push(String(e)));
      const onceEvents = events.slice(0, 5).reverse();
      events.forEach((e) => looseBus.on(e, singleEventHandler));
      onceEvents.forEach((e) => looseBus.once(e, singleEventHandler));

      looseBus.clear();

      expect(released).toEqual([...events, ...onceEvents]);
    });

    it('is released by `destroy` along with its `once` and `any` registrations', () => {
      events.forEach((e) => looseBus.on(e, singleEventHandler));
      looseBus.once(events[0], singleEventHandler);
      looseBus.any(events.slice(0, 3), singleEventHandler);

      looseBus.destroy();

      expect(looseBus.hasListeners()).toBeFalse();
    });

    it('can unsubscribe all of its events from inside an emit', () => {
      const subscriptions = events.map((e) => looseBus.on(e, () => subscriptions.forEach((s) => s())));

      expect(() => looseBus.emit(events[0], 1)).not.toThrow();
      expect(looseBus.hasListeners()).toBeFalse();
    });
  });

  describe('a bus that has not used a feature yet', () => {
    let onHook: jasmine.Spy;

    beforeEach(() => {
      onHook = jasmine.createSpy('onHook');
    });

    it('does not share state with other buses once it does', () => {
      const first = new Strongbus.Bus<TestEventMap>();
      const second = new Strongbus.Bus<TestEventMap>();
      const downstream = new Strongbus.Bus<TestEventMap>();

      first.on('foo', singleEventHandler);
      first.hook('didAddListener', onHook);
      first.pipe(downstream);
      first.next('bar');

      expect(second.hasListeners()).toBeFalse();
      expect(second.getListenerCount()).toBe(0);
      second.emit('foo', 'hawk');
      expect(singleEventHandler).not.toHaveBeenCalled();
      second.on('baz', eventSink);
      expect(onHook).not.toHaveBeenCalledWith('baz');
      expect(downstream.hasListeners()).toBeFalse();
    });

    it('can be cleared, destroyed and read before anything is subscribed', () => {
      const unused = new Strongbus.Bus<TestEventMap>();

      expect(unused.hasListeners()).toBeFalse();
      expect(unused.getListenersFor('foo').size).toBe(0);
      unused.unpipe(new Strongbus.Bus<TestEventMap>());
      unused.clear();
      unused.destroy();
      expect(unused.destroyed).toBeTrue();
    });

    it('can be used again after being cleared of everything it had', () => {
      const downstream = new Strongbus.Bus<TestEventMap>();
      bus.on('foo', singleEventHandler);
      bus.hook('didAddListener', onHook);
      bus.pipe(downstream);
      bus.clear({scope: Strongbus.ListenerScope.ANY});

      bus.on('foo', singleEventHandler);
      bus.hook('didAddListener', onHook);
      bus.pipe(downstream);
      bus.emit('foo', 'hawk');

      expect(singleEventHandler).toHaveBeenCalledWith('hawk');
      expect(onHook).toHaveBeenCalled();
    });

    it('can still hook and subscribe after being destroyed, as it could before', () => {
      bus.destroy();

      expect(() => bus.hook('didAddListener', onHook)).not.toThrow();
    });
  });

  describe('memory footprint of subscriptions', () => {
    it('costs an empty bus less than 2.5 KB', () => {
      expect(bytesRetainedPer(() => new Strongbus.Bus<TestEventMap>())).toBeLessThan(2500);
    });

    it('costs three subscriptions on a bus less than 2 KB', () => {
      const handler = (): void => undefined;
      const empty = bytesRetainedPer(() => new Strongbus.Bus<TestEventMap>());
      const subscribed = bytesRetainedPer(() => {
        const subscribedBus = new Strongbus.Bus<TestEventMap>();
        subscribedBus.on('foo', handler);
        subscribedBus.on('bar', handler);
        subscribedBus.once('foo', handler);
        return subscribedBus;
      });

      expect(subscribed - empty).toBeLessThan(2000);
    });

    it('costs a bus that dropped its only incognito subscription what it costs after dropping a plain one', () => {
      const handler = (): void => undefined;
      const afterPlain = bytesRetainedPer(() => {
        const plainBus = new Strongbus.Bus<TestEventMap>();
        plainBus.on('foo', handler)();
        return plainBus;
      });
      const afterIncognito = bytesRetainedPer(() => {
        const incognitoBus = new Strongbus.Bus<TestEventMap>();
        incognitoBus.on('foo', handler, {incognito: true})();
        return incognitoBus;
      });

      expect(afterIncognito - afterPlain).toBeLessThan(100);
    });
  });

  describe('listener bookkeeping with many handlers', () => {
    const HANDLER_COUNT = 20000;
    // the quadratic versions take tens of seconds at this size; the budget only has to separate
    // linear from quadratic, so it is deliberately loose.
    const BUDGET_MS = 3000;

    const quietLogger: Logger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined
    };

    const timeIt = (fn: () => void): number => {
      const start = Date.now();
      fn();
      return Date.now() - start;
    };

    it('registers, emits to and removes handlers on distinct events in linear time', () => {
      const events = Array.from({length: HANDLER_COUNT}, (_, i) => `event-${i}`);
      const looseBus = new Strongbus.Bus<any>({logger: quietLogger});
      let subs: Strongbus.Subscription[];

      expect(timeIt(() => {
        subs = events.map((event) => looseBus.on(event, () => null));
      })).toBeLessThan(BUDGET_MS);
      expect(timeIt(() => events.forEach((event) => looseBus.emit(event, 1)))).toBeLessThan(BUDGET_MS);
      expect(timeIt(() => subs.forEach((sub) => sub()))).toBeLessThan(BUDGET_MS);
      expect(looseBus.hasListeners()).toBeFalse();
    });

    it('registers and removes many handlers of one event in linear time', () => {
      const looseBus = new Strongbus.Bus<any>({logger: quietLogger});
      let subs: Strongbus.Subscription[];

      expect(timeIt(() => {
        subs = Array.from({length: HANDLER_COUNT}, () => looseBus.on('foo', () => null));
      })).toBeLessThan(BUDGET_MS);
      expect(looseBus.getListenerCountFor('foo')).toBe(HANDLER_COUNT);
      expect(timeIt(() => subs.forEach((sub) => sub()))).toBeLessThan(BUDGET_MS);
      expect(looseBus.hasListeners()).toBeFalse();
    });

    it('registers and removes many handlers on a bus that another bus pipes into in linear time', () => {
      const upstream = new Strongbus.Bus<any>({logger: quietLogger});
      const looseBus = new Strongbus.Bus<any>({logger: quietLogger});
      upstream.pipe(looseBus);
      let subs: Strongbus.Subscription[];

      expect(timeIt(() => {
        subs = Array.from({length: HANDLER_COUNT}, () => looseBus.on('foo', () => null));
      })).toBeLessThan(BUDGET_MS);
      expect(upstream.hasListeners()).toBeTrue();
      expect(timeIt(() => subs.forEach((sub) => sub()))).toBeLessThan(BUDGET_MS);
      expect(upstream.hasListeners()).toBeFalse();
    });

    it('registers, emits to and removes one handler on many events in linear time', () => {
      const events = Array.from({length: HANDLER_COUNT}, (_, i) => `event-${i}`);
      const looseBus = new Strongbus.Bus<any>({logger: quietLogger});
      const handler = jasmine.createSpy('handler');
      let subs: Strongbus.Subscription[];

      expect(timeIt(() => {
        subs = events.map((event) => looseBus.on(event, handler));
      })).toBeLessThan(BUDGET_MS);
      expect(timeIt(() => events.forEach((event) => looseBus.emit(event, 1)))).toBeLessThan(BUDGET_MS);
      expect(handler).toHaveBeenCalledTimes(HANDLER_COUNT);
      expect(timeIt(() => subs.forEach((sub) => sub()))).toBeLessThan(BUDGET_MS);
      expect(looseBus.hasListeners()).toBeFalse();
    });

    describe('given a downstream bus with listeners', () => {
      it('does not report the downstream listeners as own once the combined view has been read', () => {
        const downstream = new Strongbus.Bus<TestEventMap>();
        downstream.on('foo', () => null);
        bus.pipe(downstream);
        bus.on('foo', () => null);

        // reading the combined view must not leak downstream handlers into the own view
        expect(bus.getListenersFor('foo').size).toBe(2);

        expect(bus.getListenersFor('foo', {scope: Strongbus.ListenerScope.OWN}).size).toBe(1);
        expect(bus.getListenerCountFor('foo', {scope: Strongbus.ListenerScope.OWN})).toBe(1);
        expect(bus.getListenerCount({scope: Strongbus.ListenerScope.OWN})).toBe(1);
        expect(bus.getListenerCount()).toBe(2);
      });

      it('still goes idle once both buses have released a listener for the same event', () => {
        const downstream = new Strongbus.Bus<TestEventMap>();
        const onWillIdle = jasmine.createSpy('willIdle');
        const onIdle = jasmine.createSpy('idle');
        bus.hook('willIdle', onWillIdle);
        bus.hook('idle', onIdle);
        bus.pipe(downstream);
        const downstreamSub = downstream.on('foo', () => null);
        const ownSub = bus.on('foo', () => null);

        // reading the combined view must not leave downstream handlers behind in the own view
        expect(bus.getListenersFor('foo').size).toBe(2);

        downstreamSub();
        expect(onWillIdle).not.toHaveBeenCalled();
        ownSub();
        expect(onWillIdle).toHaveBeenCalledTimes(1);
        expect(onIdle).toHaveBeenCalledTimes(1);
        expect(bus.active).toBeFalse();
      });

      it('agrees with the listener count about having listeners in every scope', () => {
        const shapes = [
          {name: 'incognito edge, visible listener', incognitoEdge: true, incognitoListener: false},
          {name: 'incognito edge, incognito listener', incognitoEdge: true, incognitoListener: true},
          {name: 'visible edge, incognito listener', incognitoEdge: false, incognitoListener: true},
          {name: 'visible edge, visible listener', incognitoEdge: false, incognitoListener: false}
        ];
        for(const {name, incognitoEdge, incognitoListener} of shapes) {
          const upstream = new Strongbus.Bus<TestEventMap>({logger: quietLogger});
          const middle = new Strongbus.Bus<TestEventMap>({logger: quietLogger});
          const leaf = new Strongbus.Bus<TestEventMap>({logger: quietLogger});
          upstream.pipe(middle, {incognito: incognitoEdge});
          middle.pipe(leaf);
          leaf.on('foo', () => null, {incognito: incognitoListener});

          for(const scope of [Strongbus.ListenerScope.ANY, Strongbus.ListenerScope.OWN, Strongbus.ListenerScope.DOWNSTREAM]) {
            for(const includeIncognito of [false, true]) {
              const options = {scope, includeIncognito};
              expect(upstream.hasListeners(options))
                .withContext(`${name}, scope ${scope}, incognito ${includeIncognito}`)
                .toBe(upstream.getListenerCount(options) > 0);
            }
          }
        }
      });

      it('has listeners while only the downstream has them', () => {
        const downstream = new Strongbus.Bus<TestEventMap>();
        const sub = downstream.on('foo', () => null);
        bus.pipe(downstream);

        expect(bus.hasListeners()).toBeTrue();
        expect(bus.hasListeners({scope: Strongbus.ListenerScope.OWN})).toBeFalse();

        sub();
        expect(bus.hasListeners()).toBeFalse();
      });
    });
  });

  describe('unsubscribe queue', () => {
    let onWillRemoveListener: jasmine.Spy;
    let onRemoveListener: jasmine.Spy;
    let onWillIdle: jasmine.Spy;
    let onIdle: jasmine.Spy;

    beforeEach(() => {
      bus.hook('willRemoveListener', onWillRemoveListener = jasmine.createSpy('onWillRemoveListener'));
      bus.hook('didRemoveListener', onRemoveListener = jasmine.createSpy('onRemoveListener'));
      bus.hook('willIdle', onWillIdle = jasmine.createSpy('onWillIdle'));
      bus.hook('idle', onIdle = jasmine.createSpy('onIdle'));
    });

    it('handles unsubscribes fired from hooks', () => {
      const sub1 = bus.on('foo', () => null);
      const sub2 = bus.on('foo', () => null);
      bus.hook('willRemoveListener', () => sub2());

      sub1();
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);
    });

    it('defers a nested unsubscribe until the current removal finishes', () => {
      const order: string[] = [];
      const sub1 = bus.on('foo', () => null);
      const sub2 = bus.on('bar', () => null);
      let nested = false;

      bus.hook('willRemoveListener', (event) => {
        order.push(`willRemove:${event}`);
        if(!nested && event === 'foo') {
          nested = true;
          order.push('queue-sub2');
          sub2();
          order.push('after-queue-sub2');
        }
      });
      bus.hook('didRemoveListener', (event) => order.push(`didRemove:${event}`));

      sub1();

      // nested sub2() returns before bar's willRemove — queued, not re-entrant
      expect(order).toEqual([
        'willRemove:foo',
        'queue-sub2',
        'after-queue-sub2',
        'didRemove:foo',
        'willRemove:bar',
        'didRemove:bar'
      ]);
      expect(bus.hasListeners()).toBeFalse();
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);
    });

    it('defers unsubscribes triggered from didRemoveListener', () => {
      const order: string[] = [];
      const sub1 = bus.on('foo', () => null);
      const sub2 = bus.on('bar', () => null);
      let nested = false;

      bus.hook('willRemoveListener', (event) => order.push(`willRemove:${event}`));
      bus.hook('didRemoveListener', (event) => {
        order.push(`didRemove:${event}`);
        if(!nested && event === 'foo') {
          nested = true;
          order.push('queue-sub2');
          sub2();
          order.push('after-queue-sub2');
        }
      });

      sub1();

      expect(order).toEqual([
        'willRemove:foo',
        'didRemove:foo',
        'queue-sub2',
        'after-queue-sub2',
        'willRemove:bar',
        'didRemove:bar'
      ]);
      expect(bus.hasListeners()).toBeFalse();
    });

    it('processes a chain of nested unsubscribes in FIFO order', () => {
      const order: string[] = [];
      const sub1 = bus.on('foo', () => null);
      const sub2 = bus.on('bar', () => null);
      const sub3 = bus.on('baz', () => null);

      bus.hook('willRemoveListener', (event) => {
        order.push(`willRemove:${event}`);
        if(event === 'foo') {
          sub2();
        } else if(event === 'bar') {
          sub3();
        }
      });
      bus.hook('didRemoveListener', (event) => order.push(`didRemove:${event}`));

      sub1();

      expect(order).toEqual([
        'willRemove:foo',
        'didRemove:foo',
        'willRemove:bar',
        'didRemove:bar',
        'willRemove:baz',
        'didRemove:baz'
      ]);
      expect(bus.hasListeners()).toBeFalse();
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);
    });

    it('treats a duplicate dispose of an already-queued subscription as a no-op', () => {
      const sub1 = bus.on('foo', () => null);
      const sub2 = bus.on('bar', () => null);

      bus.hook('willRemoveListener', (event) => {
        if(event === 'foo') {
          sub2();
          sub2();
        }
      });

      sub1();

      expect(bus.hasListeners()).toBeFalse();
      expect(onWillRemoveListener).toHaveBeenCalledTimes(2);
      expect(onRemoveListener).toHaveBeenCalledTimes(2);
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);
    });

    it('removes handlers so subsequent emits do not invoke them', () => {
      const handleFoo = jasmine.createSpy('handleFoo');
      const handleBar = jasmine.createSpy('handleBar');
      const sub1 = bus.on('foo', handleFoo);
      const sub2 = bus.on('bar', handleBar);
      bus.hook('willRemoveListener', (event) => {
        if(event === 'foo') {
          sub2();
        }
      });

      sub1();
      bus.emit('foo', 'x');
      bus.emit('bar', true);

      expect(handleFoo).not.toHaveBeenCalled();
      expect(handleBar).not.toHaveBeenCalled();
    });
  });

  describe('#once', () => {
    it('subscribes handler to an event and unsubscribes after the first invocation', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      bus.once('foo', handleFoo);

      bus.emit('foo', 'elephant');
      expect(handleFoo).toHaveBeenCalledWith('elephant');

      bus.emit('foo', 'giraffe');
      expect(handleFoo).toHaveBeenCalledTimes(1);
    });

    it('does not invoke the handler if unsubscribed before the event is raised', () => {
      const handleFoo = jasmine.createSpy('handleFoo') as (fooPayload: string) => void;
      const sub = bus.once('foo', handleFoo);

      sub();
      bus.emit('foo', 'elephant');
      expect(handleFoo).not.toHaveBeenCalled();
    });

    it('does not invoke subscribers added during callbacks', () => {
      const barSpy = jasmine.createSpy();
      bus.once('bar', () => {
        bus.once('bar', barSpy);
      });
      bus.emit('bar', true);

      expect(barSpy).not.toHaveBeenCalled();
    });
  });

  describe('#any', () => {
    describe('given a list of events to listen on', () => {
      describe('given one of the events in the list is raised', () => {
        it('invokes the supplied handler with event and payload', () => {
          bus.any(['foo', 'bar'], eventSink);
          bus.emit('foo', 'flamingo');
          expect(eventSink).toHaveBeenCalledTimes(1);
          expect(eventSink.calls.mostRecent().args).toEqual(['foo', 'flamingo']);
          bus.emit('bar', true);
          expect(eventSink).toHaveBeenCalledTimes(2);
          expect(eventSink.calls.mostRecent().args).toEqual(['bar', true]);
        });
      });

      describe('given an event not in the list is raised', () => {
        it('does not invoke the handler', () => {
          bus.emit('baz', 5);
          expect(eventSink).toHaveBeenCalledTimes(0);
        });
      });

      it('returns a Subscription', () => {
        const onUnhandledEvent = jasmine.createSpy('onUnhandledEvent');
        bus = new Strongbus.Bus({onUnhandledEvent});

        const unsubFoo = bus.any(['foo', 'bar'], eventSink);
        bus.emit('foo', null);
        expect(eventSink).toHaveBeenCalledTimes(1);
        expect(onUnhandledEvent).not.toHaveBeenCalled();
        eventSink.calls.reset();

        unsubFoo();
        bus.emit('bar', null);
        expect(eventSink).not.toHaveBeenCalled();
        expect(onUnhandledEvent).toHaveBeenCalledWith('bar', null);
        onUnhandledEvent.calls.reset();

        bus.emit('baz', null);
        expect(eventSink).not.toHaveBeenCalled();
        expect(onUnhandledEvent).toHaveBeenCalledWith('baz', null);
      });
    });
  });

  describe('event delegation', () => {
    let bus2: DownstreamTestBus;
    let bus3: DownstreamTestBus;

    describe('#tap', () => {
      describe('given any event is emitted', () => {
        it('invokes the handler with a single {event, payload} message', () => {
          bus.on('foo', singleEventHandler);
          bus.tap(eventSink);

          bus.emit('foo', 'cat');
          expect(singleEventHandler).toHaveBeenCalledWith('cat');
          expect(eventSink).toHaveBeenCalledTimes(1);
          expect(eventSink).toHaveBeenCalledWith({event: 'foo', payload: 'cat'});
        });
      });

      it('delivers each raised event as its own correlated message', () => {
        const messages: {event: EventKeys<TestEventMap>; payload: unknown}[] = [];
        bus.tap((msg: Strongbus.PipedMessage<TestEventMap>) => { messages.push(msg); });

        bus.emit('foo', 'cat');
        bus.emit('baz', 7);

        expect(messages).toEqual([
          {event: 'foo', payload: 'cat'},
          {event: 'baz', payload: 7}
        ]);
      });

      describe('and given an event is raised', () => {
        it('invokes the supplied handler with a correlated {event, payload} message', () => {
          bus.tap(eventSink);
          bus.emit('foo', 'raccoon');
          expect(eventSink).toHaveBeenCalledTimes(1);
          expect(eventSink).toHaveBeenCalledWith({event: 'foo', payload: 'raccoon'});
          bus.emit('foo', 'squirrel');
          expect(eventSink).toHaveBeenCalledTimes(2);
          expect(eventSink).toHaveBeenCalledWith({event: 'foo', payload: 'squirrel'});
          bus.emit('baz', 5);
          expect(eventSink).toHaveBeenCalledTimes(3);
          expect(eventSink).toHaveBeenCalledWith({event: 'baz', payload: 5});
        });
      });

      it('returns a Subscription that stops delivery when disposed', () => {
        const sub = bus.tap(eventSink);
        bus.emit('foo', 'raccoon');
        expect(eventSink).toHaveBeenCalledTimes(1);
        sub();
        bus.emit('foo', 'fox');
        expect(eventSink).toHaveBeenCalledTimes(1);
      });
    });

    describe('#pipe', () => {
      describe('piping into another bus', () => {
        beforeEach(() => {
          bus2 = new DownstreamTestBus({emulateListenerCount: true});
        });

        describe('given an event is raised from the parent bus', () => {
          it('handles the event on the parent bus AND the downstream bus', () => {
            spyOn(bus2 as any, 'acceptFromUpstream');
            bus.pipe(bus2);

            bus.on('foo', singleEventHandler);
            bus.emit('foo', 'wow!');

            expect(singleEventHandler).toHaveBeenCalledWith('wow!');
            expect((bus2 as any).acceptFromUpstream).toHaveBeenCalledWith('foo', 'wow!');
          });
        });

        it('feeder.pipe(hub) delivers events on the first hop', () => {
          const hub = new DownstreamTestBus({});
          const received = jasmine.createSpy('received');
          hub.on('foo', received);

          bus.pipe(hub);
          bus.emit('foo', 'relay');

          expect(received).toHaveBeenCalledWith('relay');
        });

        it('counts piped listeners as handlers when events are raised', () => {
          const onUnhandledEvent = jasmine.createSpy('onUnhandledEvent');
          bus = new Strongbus.Bus({onUnhandledEvent});
          bus.emit('foo', null);
          expect(onUnhandledEvent).toHaveBeenCalled();
          onUnhandledEvent.calls.reset();

          bus.pipe(bus2);
          bus.emit('foo', null);
          expect(onUnhandledEvent).not.toHaveBeenCalled();
          bus.unpipe(bus2);

          // removed the downstream, bus has no listeners again
          bus.emit('foo', null);
          expect(onUnhandledEvent).toHaveBeenCalled();
          onUnhandledEvent.calls.reset();

          // emulate a downstream bus with no listeners attached
          bus3 = new DownstreamTestBus({emulateListenerCount: false});
          bus.pipe(bus3);

          bus.emit('foo', null);
          expect(onUnhandledEvent).toHaveBeenCalled();
        });

        it('bubbles unhandled events to the parent regardless of whether the downstream ignores them', () => {
          const onUnhandledBus = jasmine.createSpy('onUnhandledBus');
          const onUnhandledBus3 = jasmine.createSpy('onUnhandledBus3');
          bus = new Strongbus.Bus({onUnhandledEvent: onUnhandledBus});
          bus2 = new DownstreamTestBus({onUnhandledEvent: 'ignore'});
          bus3 = new DownstreamTestBus({onUnhandledEvent: onUnhandledBus3, emulateListenerCount: false});

          bus.pipe(bus2);
          bus.pipe(bus3);
          bus.emit('foo', null);
          expect(onUnhandledBus3).toHaveBeenCalled();
          expect(onUnhandledBus).toHaveBeenCalled();
        });

        it('blocks unfiltered multi-hop passthrough and warns per unique unsound path', () => {
          const logger = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
          bus = new Strongbus.Bus({name: 'A'});
          bus2 = new DownstreamTestBus({name: 'B', logger: () => logger});
          bus3 = new DownstreamTestBus({name: 'C'});
          const bus4 = new DownstreamTestBus({name: 'D'});
          const receivedOn3 = jasmine.createSpy('receivedOn3');
          bus3.on('foo', receivedOn3);

          spyOn(bus2 as any, 'acceptFromUpstream').and.callThrough();
          bus.pipe(bus2);
          bus2.pipe(bus3);

          bus.emit('foo', 'woot');
          expect((bus2 as any).acceptFromUpstream).toHaveBeenCalledWith('foo', 'woot');
          expect(receivedOn3).not.toHaveBeenCalled();
          expect(logger.warn).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeGraph(bus2.name, bus.name, bus3.name)
          );

          logger.warn.calls.reset();
          bus2.pipe(bus4);
          expect(logger.warn).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeGraph(bus2.name, bus.name, bus4.name)
          );

          logger.warn.calls.reset();
          const feeder2 = new Strongbus.Bus({name: 'A2'});
          feeder2.pipe(bus2);
          expect(logger.warn).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeGraph(bus2.name, feeder2.name, bus3.name)
          );
          expect(logger.warn).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeGraph(bus2.name, feeder2.name, bus4.name)
          );
        });

        it('infos when a previously unsound path is removed', () => {
          const logger = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
          bus = new Strongbus.Bus({name: 'A'});
          bus2 = new DownstreamTestBus({name: 'B', logger: () => logger});
          bus3 = new DownstreamTestBus({name: 'C'});

          bus.pipe(bus2);
          bus2.pipe(bus3);
          expect(logger.warn).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeGraph(bus2.name, bus.name, bus3.name)
          );

          logger.info.calls.reset();
          bus2.unpipe(bus3);
          expect(logger.info).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeGraphResolved(bus2.name, bus.name, bus3.name)
          );

          bus2.pipe(bus3);
          expect(logger.warn).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeGraph(bus2.name, bus.name, bus3.name)
          );

          logger.info.calls.reset();
          bus.unpipe(bus2);
          expect(logger.info).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeGraphResolved(bus2.name, bus.name, bus3.name)
          );
        });

        it('warns when trying to add a filter to an existing unfiltered edge', () => {
          const logger = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
          bus = new Strongbus.Bus({name: 'A'});
          bus2 = new DownstreamTestBus({name: 'B', logger: () => logger});
          bus3 = new DownstreamTestBus({name: 'C'});
          const received = jasmine.createSpy('received');
          bus3.on('foo', received);

          bus.pipe(bus2);
          bus2.pipe(bus3);
          logger.warn.calls.reset();

          bus2.pipe(Strongbus.ASSUMED_SOUND_EDGE).pipe(bus3);
          expect(logger.warn).toHaveBeenCalledWith(
            StrongbusLogMessages.unsoundPipeEdgeFilterUpgrade(bus2.name, bus3.name)
          );

          bus.emit('foo', 'still-blocked');
          expect(received).not.toHaveBeenCalled();
        });

        it('allows filtered multi-hop relay for matching events', () => {
          bus2 = new DownstreamTestBus({});
          bus3 = new DownstreamTestBus({});
          const fooOn3 = jasmine.createSpy('fooOn3');
          const barOn3 = jasmine.createSpy('barOn3');
          bus3.on('foo', fooOn3);
          bus3.on('bar', barOn3);

          bus.pipe(bus2);
          bus2.pipe((msg: Strongbus.PipedMessage<TestEventMap>) => msg.event === 'foo').pipe(bus3);

          bus.emit('foo', 'through');
          bus.emit('bar', true);

          expect(fooOn3).toHaveBeenCalledWith('through');
          expect(barOn3).not.toHaveBeenCalled();
        });

        it('delivers local emit on a bridge bus to unfiltered downstream even when inbound pipes exist', () => {
          bus2 = new DownstreamTestBus({});
          bus3 = new DownstreamTestBus({});
          const received = jasmine.createSpy('received');
          bus3.on('bar', received);

          bus.pipe(bus2);
          bus2.pipe(bus3);

          bus2.emit('bar', false);
          expect(received).toHaveBeenCalledWith(false);

          received.calls.reset();
          bus.emit('foo', 'nope');
          expect(received).not.toHaveBeenCalled();
        });
      });
    });

    describe('given a bus two pipes upstream of the listeners', () => {
      let source: Strongbus.Bus<TestEventMap>;
      let middle: Strongbus.Bus<TestEventMap>;
      let sink: Strongbus.Bus<TestEventMap>;
      let lifecycle: string[];

      beforeEach(() => {
        source = new Strongbus.Bus<TestEventMap>();
        middle = new Strongbus.Bus<TestEventMap>();
        sink = new Strongbus.Bus<TestEventMap>();
        source.pipe(middle).pipe(sink);
        lifecycle = [];
        for(const hook of ['active', 'willIdle', 'idle'] as const) {
          source.hook(hook, () => lifecycle.push(hook));
        }
      });

      for(const listenerCount of [1, 2]) {
        describe(`and given ${listenerCount} listener(s)`, () => {
          beforeEach(() => {
            for(let i = 0; i < listenerCount; i++) {
              sink.on('foo', () => i);
            }
            lifecycle.length = 0;
          });

          describe('and given the middle bus has unpiped', () => {
            beforeEach(() => middle.unpipe(sink));

            it('idles the source once', () => {
              expect(lifecycle).toEqual(['willIdle', 'idle']);
              expect(source.active).toBeFalse();
            });

            it('activates the source again on the next listener', () => {
              middle.pipe(sink);

              expect(lifecycle).toEqual(['willIdle', 'idle', 'active']);
            });
          });

          describe('and given the middle bus has been destroyed', () => {
            beforeEach(() => middle.destroy());

            it('idles the source once', () => {
              expect(lifecycle).toEqual(['willIdle', 'idle']);
              expect(source.active).toBeFalse();
            });
          });

          describe('and given a further bus pipes into the source', () => {
            let origin: Strongbus.Bus<TestEventMap>;

            beforeEach(() => {
              origin = new Strongbus.Bus<TestEventMap>();
              origin.pipe(source);
            });

            describe('and given the middle bus has unpiped', () => {
              beforeEach(() => middle.unpipe(sink));

              it('idles the further bus', () => {
                expect(origin.active).toBeFalse();
              });
            });
          });

          describe('and given the middle bus has removed its downstream pipes', () => {
            beforeEach(() => middle.clear({scope: Strongbus.ListenerScope.DOWNSTREAM}));

            it('idles the source once', () => {
              expect(lifecycle).toEqual(['willIdle', 'idle']);
            });
          });
        });
      }

      describe('and given the middle bus unpipes while the last listener is being removed', () => {
        beforeEach(() => {
          sink.hook('willIdle', () => middle.unpipe(sink));
          const subscription = sink.on('foo', () => undefined);
          lifecycle.length = 0;
          subscription();
        });

        it('idles the source once', () => {
          expect(lifecycle).toEqual(['willIdle', 'idle']);
        });

        it('activates the source again on the next listener', () => {
          middle.pipe(sink);
          sink.on('foo', () => undefined);

          expect(lifecycle).toEqual(['willIdle', 'idle', 'active']);
        });
      });

      describe('and given the middle bus unpipes once the last listener has been removed', () => {
        beforeEach(() => {
          sink.hook('didRemoveListener', () => middle.unpipe(sink));
          const subscription = sink.on('foo', () => undefined);
          subscription();
        });

        it('idles the middle bus', () => {
          expect(middle.active).toBeFalse();
        });

        it('idles the source', () => {
          expect(source.active).toBeFalse();
        });
      });

      describe('and given the source has its own listener', () => {
        beforeEach(() => {
          source.on('foo', () => undefined);
          sink.on('foo', () => undefined);
          lifecycle.length = 0;
          middle.unpipe(sink);
        });

        it('keeps the source active', () => {
          expect(lifecycle).toEqual([]);
          expect(source.active).toBeTrue();
        });
      });

      describe('and given a second path reaches the listener', () => {
        let other: Strongbus.Bus<TestEventMap>;

        beforeEach(() => {
          other = new Strongbus.Bus<TestEventMap>();
          source.pipe(other).pipe(sink);
          sink.on('foo', () => undefined);
          lifecycle.length = 0;
          middle.unpipe(sink);
        });

        it('keeps the source active', () => {
          expect(source.active).toBeTrue();
        });

        it('idles the source when that path is removed too', () => {
          lifecycle.length = 0;
          other.unpipe(sink);

          expect(source.active).toBeFalse();
          expect(lifecycle).toEqual(['willIdle', 'idle']);
        });
      });
    });

    describe('given a listener reachable through more than one pipe', () => {
      let source: Strongbus.Bus<TestEventMap>;
      let left: Strongbus.Bus<TestEventMap>;
      let right: Strongbus.Bus<TestEventMap>;
      let lifecycle: string[];
      const handler = (): void => undefined;

      beforeEach(() => {
        source = new Strongbus.Bus<TestEventMap>();
        left = new Strongbus.Bus<TestEventMap>();
        right = new Strongbus.Bus<TestEventMap>();
        source.pipe(left);
        lifecycle = [];
        source.hook('willIdle', () => lifecycle.push('willIdle'));
        source.hook('idle', () => lifecycle.push('idle'));
      });

      describe('and given a direct pipe and a pipe through another bus', () => {
        beforeEach(() => {
          source.pipe(right);
          left.pipe(right);
          right.on('foo', handler);
          source.unpipe(right);
        });

        it('keeps the source active', () => {
          expect(lifecycle).toEqual([]);
          expect(source.active).toBeTrue();
        });
      });

      describe('and given two routes to the same bus', () => {
        let sink: Strongbus.Bus<TestEventMap>;

        beforeEach(() => {
          sink = new Strongbus.Bus<TestEventMap>();
          source.pipe(right);
          left.pipe(sink);
          right.pipe(sink);
          sink.on('foo', handler);
        });

        describe('and given one route has been unpiped', () => {
          beforeEach(() => left.unpipe(sink));

          it('keeps the source active', () => {
            expect(lifecycle).toEqual([]);
            expect(source.active).toBeTrue();
          });
        });

        describe('and given both routes have been unpiped', () => {
          beforeEach(() => {
            left.unpipe(sink);
            right.unpipe(sink);
          });

          it('idles the source once', () => {
            expect(lifecycle).toEqual(['willIdle', 'idle']);
          });
        });

        describe('and given the listener has been removed', () => {
          beforeEach(() => sink.off('foo', handler));

          it('tells the source once that it will idle, then idles it', () => {
            expect(lifecycle).toEqual(['willIdle', 'idle']);
          });
        });
      });

      describe('and given the same function on two downstream buses', () => {
        beforeEach(() => {
          source.pipe(right);
          left.on('foo', handler);
          right.on('foo', handler);
        });

        describe('and given one of them has unsubscribed', () => {
          beforeEach(() => left.off('foo', handler));

          it('keeps the source active', () => {
            expect(lifecycle).toEqual([]);
            expect(source.active).toBeTrue();
          });
        });

        describe('and given one of them has been unpiped', () => {
          beforeEach(() => source.unpipe(left));

          it('keeps the source active', () => {
            expect(lifecycle).toEqual([]);
            expect(source.active).toBeTrue();
          });
        });

        describe('and given both have unsubscribed', () => {
          beforeEach(() => {
            left.off('foo', handler);
            right.off('foo', handler);
          });

          it('idles the source once', () => {
            expect(lifecycle).toEqual(['willIdle', 'idle']);
          });
        });
      });
    });

    describe('given lifecycle hooks that unsubscribe while listeners are being removed', () => {
      let source: Strongbus.Bus<TestEventMap>;
      let middle: Strongbus.Bus<TestEventMap>;
      let sink: Strongbus.Bus<TestEventMap>;
      let lifecycle: string[];
      const handler = (): void => undefined;
      const ownHandler = (): void => undefined;

      const record = (target: Strongbus.Bus<TestEventMap>): void => {
        target.hook('willIdle', () => lifecycle.push('willIdle'));
        target.hook('idle', () => lifecycle.push('idle'));
      };

      beforeEach(() => {
        source = new Strongbus.Bus<TestEventMap>();
        middle = new Strongbus.Bus<TestEventMap>();
        sink = new Strongbus.Bus<TestEventMap>();
        source.pipe(middle);
        lifecycle = [];
      });

      describe('and given an upstream willIdle hook removes the listener being unpiped', () => {
        beforeEach(() => {
          const other = new Strongbus.Bus<TestEventMap>();
          other.pipe(middle).pipe(sink);
          sink.on('foo', handler);
          source.hook('willIdle', () => sink.off('foo', handler));
          record(other);
          middle.unpipe(sink);
        });

        it('sends the other upstream bus nothing after it has idled', () => {
          expect(lifecycle).toEqual(['willIdle', 'idle']);
        });
      });

      describe("and given a hook removes the source's own listener during an unpipe", () => {
        beforeEach(() => {
          middle.pipe(sink);
          sink.on('foo', handler);
          source.on('bar', ownHandler);
          middle.hook('willRemoveListener', () => source.off('bar', ownHandler));
          record(source);
          middle.unpipe(sink);
        });

        it('tells the source once that it will idle, then idles it', () => {
          expect(lifecycle).toEqual(['willIdle', 'idle']);
        });
      });

      describe("and given a hook removes the source's own listener during an unsubscribe", () => {
        beforeEach(() => {
          source.on('bar', ownHandler);
          middle.on('foo', handler);
          middle.hook('willRemoveListener', () => source.off('bar', ownHandler));
          record(source);
          middle.off('foo', handler);
        });

        it('tells the source it will idle before idling it', () => {
          expect(lifecycle).toEqual(['willIdle', 'idle']);
        });
      });
    });

    describe('#unpipe', () => {
      describe('unpiping another bus', () => {
        beforeEach(() => {
          bus2 = new DownstreamTestBus({emulateListenerCount: true});
        });

        it('removes a piped msg bus', () => {
          spyOn(bus2 as any, 'acceptFromUpstream');
          bus.pipe(bus2);

          bus.emit('foo', 'wow!');

          expect((bus2 as any).acceptFromUpstream).toHaveBeenCalledWith('foo', 'wow!');
          ((bus2 as any).acceptFromUpstream as jasmine.Spy).calls.reset();

          bus.unpipe(bus2);

          bus.emit('foo', 'wow!');
          expect((bus2 as any).acceptFromUpstream).not.toHaveBeenCalled();
        });

        it('breaks the a chain of piped buses', () => {
          bus3 = new DownstreamTestBus({});
          spyOn(bus2 as any, 'acceptFromUpstream').and.callThrough();
          spyOn(bus3 as any, 'acceptFromUpstream').and.callThrough();
          const receivedOn3 = jasmine.createSpy('receivedOn3');
          bus3.on('foo', receivedOn3);

          bus.pipe(bus2).pipe(bus3);
          bus.emit('foo', null);

          expect((bus2 as any).acceptFromUpstream).toHaveBeenCalledWith('foo', null);
          expect(receivedOn3).not.toHaveBeenCalled();
          ((bus2 as any).acceptFromUpstream as jasmine.Spy).calls.reset();
          receivedOn3.calls.reset();

          bus.unpipe(bus2);
          bus.emit('foo', null);
          expect((bus2 as any).acceptFromUpstream).not.toHaveBeenCalled();
          expect(receivedOn3).not.toHaveBeenCalled();

          // bus2 is still delegating to bus3 via the chain for local emits
          bus2.emit('foo', null);
          expect(receivedOn3).toHaveBeenCalledWith(null);
        });
      });
    });
  });

  describe('#hook', () => {
    let onWillAddListener: jasmine.Spy;
    let onWillRemoveListener: jasmine.Spy;
    let onAddListener: jasmine.Spy;
    let onRemoveListener: jasmine.Spy;
    let onWillActivate: jasmine.Spy;
    let onActive: jasmine.Spy;
    let onWillIdle: jasmine.Spy;
    let onIdle: jasmine.Spy;
    let onError: jasmine.Spy;

    beforeEach(() => {
      bus.hook('willAddListener', onWillAddListener = jasmine.createSpy('onWillAddListener'));
      bus.hook('didAddListener', onAddListener = jasmine.createSpy('onAddListener'));
      bus.hook('willRemoveListener', onWillRemoveListener = jasmine.createSpy('onWillRemoveListener'));
      bus.hook('didRemoveListener', onRemoveListener = jasmine.createSpy('onRemoveListener'));
      bus.hook('willActivate', onWillActivate = jasmine.createSpy('onWillActivate'));
      bus.hook('active', onActive = jasmine.createSpy('onActive'));
      bus.hook('willIdle', onWillIdle = jasmine.createSpy('onWillIdle'));
      bus.hook('idle', onIdle = jasmine.createSpy('onIdle'));
      bus.hook('error', onError = jasmine.createSpy('error'));
    });

    it('allows subscription to meta events', () => {
      onWillActivate.and.callFake(() => expect(bus.hasListeners()).toBeFalse());
      onActive.and.callFake(() => expect(bus.hasListeners()).toBeTrue());
      onWillIdle.and.callFake(() => expect(bus.hasListeners()).toBeTrue());
      onIdle.and.callFake(() => expect(bus.hasListeners()).toBeFalse());

      const foosub = bus.on('foo', singleEventHandler);
      expect(onWillAddListener).toHaveBeenCalledWith('foo');
      expect(onAddListener).toHaveBeenCalledWith('foo');
      expect(onWillActivate).toHaveBeenCalled();
      expect(onActive).toHaveBeenCalled();

      foosub();
      expect(onWillRemoveListener).toHaveBeenCalledWith('foo');
      expect(onRemoveListener).toHaveBeenCalledWith('foo');
      expect(onWillIdle).toHaveBeenCalled();
      expect(onIdle).toHaveBeenCalled();
    });

    it('does not emit events if the subscription is invoked a second time', () => {
      const foosub = bus.on('foo', singleEventHandler);
      foosub();

      onWillRemoveListener.calls.reset();
      onRemoveListener.calls.reset();
      onWillIdle.calls.reset();
      onIdle.calls.reset();

      foosub();
      expect(onWillRemoveListener).not.toHaveBeenCalled();
      expect(onRemoveListener).not.toHaveBeenCalled();
      expect(onWillIdle).not.toHaveBeenCalled();
      expect(onIdle).not.toHaveBeenCalled();
    });

    it('only raises "willActivate" and "active" events when the bus goes from 0 to 1 listeners', () => {
      expect(bus.hasListeners()).toBeFalsy();
      bus.on('foo', singleEventHandler);
      expect(onWillActivate).toHaveBeenCalled();
      expect(onActive).toHaveBeenCalledTimes(1);
      expect(bus.hasListeners()).toBeTruthy();

      bus.on('bar', singleEventHandler);
      expect(onWillActivate).toHaveBeenCalledTimes(1);
      expect(onActive).toHaveBeenCalledTimes(1);
    });

    it('only raises "willIdle" and "idle" events when the bus goes from 1 to 0 listeners', () => {
      expect(bus.hasListeners()).toBeFalsy();
      const foosub = bus.on('foo', singleEventHandler);
      const barsub = bus.on('bar', singleEventHandler);
      expect(onWillIdle).toHaveBeenCalledTimes(0);
      expect(onIdle).toHaveBeenCalledTimes(0);

      // unsubscribe from bar
      barsub();
      expect(onWillIdle).toHaveBeenCalledTimes(0);
      expect(onIdle).toHaveBeenCalledTimes(0);

      // second bar unsubscription does not trigger onIdle
      barsub();
      expect(onWillIdle).toHaveBeenCalledTimes(0);
      expect(onIdle).toHaveBeenCalledTimes(0);

      // unsubscribing to foo now triggers the onIdle
      foosub();
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);

      foosub();
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);
    });

    it('can distinguish between diffierent subscriptions to the same event', () => {
      expect(bus.hasListeners()).toBeFalsy();
      const foosub1 = bus.on('foo', singleEventHandler);
      const foosub2 = bus.on('foo', () => true);
      expect(onWillIdle).toHaveBeenCalledTimes(0);
      expect(onIdle).toHaveBeenCalledTimes(0);

      // unsubscribe from bar
      foosub1();
      expect(onWillIdle).toHaveBeenCalledTimes(0);
      expect(onIdle).toHaveBeenCalledTimes(0);

      // second bar unsubscription does not trigger onIdle
      foosub1();
      expect(onWillIdle).toHaveBeenCalledTimes(0);
      expect(onIdle).toHaveBeenCalledTimes(0);

      // unsubscribing to foo now triggers the onIdle
      foosub2();
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);

      foosub2();
      expect(onWillIdle).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);
    });

    describe('lifecycle hook ordering', () => {
      const otherEventHandler = jasmine.createSpy('otherEventHandler');

      it('brackets activation before the first listener add when subscribing directly', () => {
        const order: string[] = [];
        onWillAddListener.and.callFake((event) => order.push(`willAdd:${event}`));
        onAddListener.and.callFake((event) => order.push(`didAdd:${event}`));
        onWillActivate.and.callFake(() => order.push('willActivate'));
        onActive.and.callFake(() => order.push('active'));

        bus.on('foo', singleEventHandler);
        bus.on('foo', otherEventHandler);

        expect(order).toEqual([
          'willActivate',
          'willAdd:foo',
          'didAdd:foo',
          'active',
          'willAdd:foo',
          'didAdd:foo'
        ]);
      });

      it('brackets idle before the last listener remove when unsubscribing directly', () => {
        const sub1 = bus.on('foo', singleEventHandler);
        const sub2 = bus.on('foo', otherEventHandler);

        const order: string[] = [];
        onWillRemoveListener.and.callFake((event) => order.push(`willRemove:${event}`));
        onRemoveListener.and.callFake((event) => order.push(`didRemove:${event}`));
        onWillIdle.and.callFake(() => order.push('willIdle'));
        onIdle.and.callFake(() => order.push('idle'));

        sub1.unsubscribe();
        sub2.unsubscribe();

        expect(order).toEqual([
          'willRemove:foo',
          'didRemove:foo',
          'willIdle',
          'willRemove:foo',
          'didRemove:foo',
          'idle'
        ]);
      });
    });

    describe('error events', () => {
      it('emits "error" when errors are thrown in the listener', () => {
        const error = new Error('Error in callback');
        bus.on('bar', () => {
          throw error;
        });
        bus.emit('bar', true);
        expect(onError).toHaveBeenCalledWith({
          error,
          event: 'bar'
        });
      });

      it('emits "error" when the listener returns a promise that rejects', async () => {
        const error = new Error('Error in callback');
        bus.on('bar', () => (
          Promise.reject(error)
        ));
        bus.emit('bar', true);

        // wait for promises to be processed
        await Promise.resolve();

        expect(onError).toHaveBeenCalledWith({
          error,
          event: 'bar'
        });
      });

      it('emits an "error" event if a synchronous error is thrown in a hook', () => {
        const error = new Error('error');
        bus.hook('active', () => {
          throw error;
        });
        bus.on('foo', () => void(0));
        expect(onError).toHaveBeenCalledWith({
          error,
          event: 'active'
        });
      });

      it('emits "error" when a hook returns a promise that rejects', async () => {
        const error = new Error('error');
        bus.hook('active', () => (
          Promise.reject(error)
        ));
        bus.on('foo', () => void(0));

        // wait for promises to be processed
        await Promise.resolve();

        expect(onError).toHaveBeenCalledWith({
          error,
          event: 'active'
        });
      });

      describe('given the "error" handler itself fails', () => {
        let logger: jasmine.SpyObj<Logger>;
        let loggingBus: Strongbus.Bus<TestEventMap>;
        const originalError = new Error('error in listener');

        beforeEach(() => {
          logger = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
          loggingBus = new Strongbus.Bus<TestEventMap>({logger});
          loggingBus.on('bar', () => {
            throw originalError;
          });
        });

        it('logs (rather than re-emitting "error") when the handler throws synchronously', () => {
          const handlerError = new Error('error handler exploded');
          loggingBus.hook('error', () => {
            throw handlerError;
          });

          loggingBus.emit('bar', true);

          expect(logger.error).toHaveBeenCalledWith(
            jasmine.objectContaining({
              ...StrongbusLogMessages.errorHandlerFailed({
                errorHandlerError: handlerError,
                originalEvent: 'bar',
                eventHandlerError: originalError
              }),
              context: jasmine.objectContaining({
                errorHandlerError: handlerError,
                originalEvent: 'bar',
                eventHandlerError: originalError
              })
            })
          );
        });

        it('logs (rather than re-emitting "error") when the handler returns a rejecting promise', async () => {
          const handlerError = new Error('async error handler exploded');
          loggingBus.hook('error', () => Promise.reject(handlerError));

          loggingBus.emit('bar', true);

          // wait for the rejected promise to be processed
          await sleep(1);

          expect(logger.error).toHaveBeenCalledWith(
            jasmine.objectContaining({
              ...StrongbusLogMessages.asyncErrorHandlerFailed({
                errorHandlerError: handlerError,
                originalEvent: 'bar',
                eventHandlerError: originalError
              }),
              context: jasmine.objectContaining({
                errorHandlerError: handlerError,
                originalEvent: 'bar',
                eventHandlerError: originalError
              })
            })
          );
        });
      });

      describe('given no "error" hook is registered and unhandled error logging is suppressed (default)', () => {
        let logger: jasmine.SpyObj<Logger>;
        const error = new Error('error in listener');

        beforeEach(() => {
          logger = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
        });

        it('drops an error thrown by a listener', () => {
          const unhooked = new Strongbus.Bus<TestEventMap>({logger});
          unhooked.on('bar', () => {
            throw error;
          });

          unhooked.emit('bar', true);

          expect(logger.error).not.toHaveBeenCalled();
        });

        it('logs when Bus.configure turns suppression off', () => {
          Strongbus.Bus.configure({suppressDefaultUnhandledErrorLogging: false});
          try {
            const unhooked = new Strongbus.Bus<TestEventMap>({logger});
            unhooked.on('bar', () => {
              throw error;
            });

            unhooked.emit('bar', true);
          } finally {
            Strongbus.Bus.configure({suppressDefaultUnhandledErrorLogging: true});
          }

          expect(logger.error).toHaveBeenCalledTimes(1);
        });
      });

      describe('given no "error" hook is registered and unhandled error logging is not suppressed', () => {
        let logger: jasmine.SpyObj<Logger>;
        let unhooked: Strongbus.Bus<TestEventMap>;
        const error = new Error('error in listener');

        beforeEach(() => {
          logger = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
          unhooked = new Strongbus.Bus<TestEventMap>({
            logger,
            name: 'unhooked',
            suppressDefaultUnhandledErrorLogging: false
          });
        });

        it('logs an error thrown by a listener through the bus logger', () => {
          unhooked.on('bar', () => {
            throw error;
          });

          unhooked.emit('bar', true);

          expect(logger.error).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.unhandledError(unhooked.name, 'bar', error)
          );
        });

        it('logs a listener that rejects asynchronously', async () => {
          unhooked.on('bar', () => Promise.reject(error));

          unhooked.emit('bar', true);
          await sleep(1);

          expect(logger.error).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.unhandledError(unhooked.name, 'bar', error)
          );
        });

        it('logs an error thrown by a lifecycle hook', () => {
          unhooked.hook('active', () => {
            throw error;
          });

          unhooked.on('foo', singleEventHandler);

          expect(logger.error).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.unhandledError(unhooked.name, 'active', error)
          );
        });

        it('logs a non-Error throw as an Error', () => {
          unhooked.on('bar', () => {
            throw {reason: 'not an Error'};
          });

          unhooked.emit('bar', true);

          const {context} = logger.error.calls.mostRecent().args[0];
          expect((context as {error: unknown}).error).toEqual(jasmine.any(Error));
        });

        it('does not log once an "error" hook is registered', () => {
          const onUnhookedError = jasmine.createSpy('onUnhookedError');
          unhooked.hook('error', onUnhookedError);
          unhooked.on('bar', () => {
            throw error;
          });

          unhooked.emit('bar', true);

          expect(onUnhookedError).toHaveBeenCalledOnceWith({error, event: 'bar'});
          expect(logger.error).not.toHaveBeenCalled();
        });

        it('logs again once the last "error" hook is unsubscribed', () => {
          unhooked.hook('error', jasmine.createSpy('onError'))();
          unhooked.on('bar', () => {
            throw error;
          });

          unhooked.emit('bar', true);

          expect(logger.error).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.unhandledError(unhooked.name, 'bar', error)
          );
        });
      });
    });

    describe('given bus has downstreams', () => {
      let downstream: DownstreamTestBus;
      let onDownstreamWillAddListener: jasmine.Spy;
      let onDownstreamDidAddListener: jasmine.Spy;
      let onDownstreamWillRemoveListener: jasmine.Spy;
      let onDownstreamDidRemoveListener: jasmine.Spy;
      let onDownstreamWillActivate: jasmine.Spy;
      let onDownstreamActive: jasmine.Spy;
      let onDownstreamWillIdle: jasmine.Spy;
      let onDownstreamIdle: jasmine.Spy;

      beforeEach(() => {
        downstream = new DownstreamTestBus({});
        bus.pipe(downstream);

        downstream.hook('willAddListener', onDownstreamWillAddListener = jasmine.createSpy('onDownstreamWillAddListener'));
        downstream.hook('didAddListener', onDownstreamDidAddListener = jasmine.createSpy('onDownstreamDidAddListener'));
        downstream.hook('willRemoveListener', onDownstreamWillRemoveListener = jasmine.createSpy('onDownstreamWillRemoveListener'));
        downstream.hook('didRemoveListener', onDownstreamDidRemoveListener = jasmine.createSpy('onDownstreamDidRemoveListener'));
        downstream.hook('willActivate', onDownstreamWillActivate = jasmine.createSpy('onDownstreamWillActivate'));
        downstream.hook('active', onDownstreamActive = jasmine.createSpy('onDownstreamActive'));
        downstream.hook('willIdle', onDownstreamWillIdle = jasmine.createSpy('onDownstreamWillIdle'));
        downstream.hook('idle', onDownstreamIdle = jasmine.createSpy('onDownstreamIdle'));
      });

      it('bubbles events from downstreams', () => {
        const sub = downstream.on('foo', singleEventHandler);
        expect(onDownstreamWillAddListener).toHaveBeenCalledWith('foo');
        expect(onWillAddListener).toHaveBeenCalledWith('foo');

        expect(onDownstreamDidAddListener).toHaveBeenCalledWith('foo');
        expect(onAddListener).toHaveBeenCalledWith('foo');

        expect(onDownstreamWillActivate).toHaveBeenCalled();
        expect(onWillActivate).toHaveBeenCalled();

        expect(onDownstreamActive).toHaveBeenCalled();
        expect(onActive).toHaveBeenCalled();


        sub.unsubscribe();
        expect(onDownstreamWillRemoveListener).toHaveBeenCalledWith('foo');
        expect(onRemoveListener).toHaveBeenCalledWith('foo');

        expect(onDownstreamDidRemoveListener).toHaveBeenCalledWith('foo');
        expect(onRemoveListener).toHaveBeenCalledWith('foo');

        expect(onDownstreamWillIdle).toHaveBeenCalled();
        expect(onWillIdle).toHaveBeenCalled();

        expect(onDownstreamIdle).toHaveBeenCalled();
        expect(onIdle).toHaveBeenCalled();
      });


      it('raises "active" events independently of downstreams', () => {
        expect(onActive).toHaveBeenCalledTimes(0);
        expect(onDownstreamActive).toHaveBeenCalledTimes(0);
        bus.on('foo', singleEventHandler);
        expect(onActive).toHaveBeenCalledTimes(1);
        expect(onDownstreamActive).toHaveBeenCalledTimes(0);
        downstream.on('foo', singleEventHandler);
        expect(onDownstreamActive).toHaveBeenCalledTimes(1);
        expect(onActive).toHaveBeenCalledTimes(1);
      });

      it('raises "idle" events independently of downstreams', () => {
        const foosub = bus.on('foo', singleEventHandler);
        const fooSub2 = downstream.on('foo', singleEventHandler);

        fooSub2.unsubscribe();
        expect(onDownstreamIdle).toHaveBeenCalledTimes(1);
        onDownstreamIdle.calls.reset();
        expect(onIdle).toHaveBeenCalledTimes(0);

        foosub.unsubscribe();
        expect(onDownstreamIdle).toHaveBeenCalledTimes(0);
        expect(onIdle).toHaveBeenCalledTimes(1);
      });
    });

    describe('given a downstream already has listeners before pipe', () => {
      it('bubbles add-listener hooks when the downstream link is created', () => {
        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);

        bus.pipe(downstream);

        expect(onWillAddListener).toHaveBeenCalledWith('foo');
        expect(onAddListener).toHaveBeenCalledWith('foo');
        expect(onWillActivate).toHaveBeenCalled();
        expect(onActive).toHaveBeenCalled();
        expect(bus.active).toBeTrue();
      });

      it('bubbles add-listener hooks from nested downstreams when the upstream link is created', () => {
        const node2 = new DownstreamTestBus({});
        const node1 = new DownstreamTestBus({});
        node2.on('foo', singleEventHandler);
        node1.pipe(node2);

        bus.pipe(node1);

        expect(onAddListener).toHaveBeenCalledWith('foo');
        expect(onActive).toHaveBeenCalled();
        expect(bus.active).toBeTrue();
      });
    });

    describe('given unpipe disconnects a downstream with listeners', () => {
      it('bubbles remove-listener hooks when the downstream link is removed', () => {
        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);
        bus.pipe(downstream);

        onWillRemoveListener.calls.reset();
        onRemoveListener.calls.reset();
        onWillIdle.calls.reset();
        onIdle.calls.reset();

        bus.unpipe(downstream);

        expect(onWillRemoveListener).toHaveBeenCalledWith('foo');
        expect(onRemoveListener).toHaveBeenCalledWith('foo');
        expect(onWillIdle).toHaveBeenCalled();
        expect(onIdle).toHaveBeenCalled();
      });

      it('clears downstream listeners from introspection after unpipe', () => {
        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);
        bus.pipe(downstream);

        expect(bus.hasListenersFor('foo')).toBeTrue();

        bus.unpipe(downstream);

        expect(bus.hasListenersFor('foo')).toBeFalse();
        expect(bus.getListenerCountFor('foo', {scope: Strongbus.ListenerScope.DOWNSTREAM})).toBe(0);
      });

      it('marks the upstream bus idle when the downstream was its only downstream demand', () => {
        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);
        bus.pipe(downstream);

        expect(bus.active).toBeTrue();

        bus.unpipe(downstream);

        expect(bus.active).toBeFalse();
        expect(onIdle).toHaveBeenCalled();
      });

      it('does not mark the upstream bus idle when another downstream still has listeners', () => {
        const downstream1 = new DownstreamTestBus({});
        const downstream2 = new DownstreamTestBus({});
        downstream1.on('foo', singleEventHandler);
        downstream2.on('bar', singleEventHandler);
        bus.pipe(downstream1);
        bus.pipe(downstream2);

        onWillIdle.calls.reset();
        onIdle.calls.reset();

        bus.unpipe(downstream1);

        expect(bus.active).toBeTrue();
        expect(onWillIdle).not.toHaveBeenCalled();
        expect(onIdle).not.toHaveBeenCalled();
      });
    });

    describe('given downstream sync reconciles pre-existing listeners', () => {
      const otherEventHandler = jasmine.createSpy('otherEventHandler');
      let nonCoalescingBus: Strongbus.Bus<TestEventMap>;

      beforeEach(() => {
        nonCoalescingBus = new Strongbus.Bus<TestEventMap>({coalesceDownstreamLifecycleEvents: false});
        nonCoalescingBus.hook('willAddListener', onWillAddListener = jasmine.createSpy('onWillAddListener'));
        nonCoalescingBus.hook('didAddListener', onAddListener = jasmine.createSpy('onAddListener'));
        nonCoalescingBus.hook('willRemoveListener', onWillRemoveListener = jasmine.createSpy('onWillRemoveListener'));
        nonCoalescingBus.hook('didRemoveListener', onRemoveListener = jasmine.createSpy('onRemoveListener'));
        nonCoalescingBus.hook('willActivate', onWillActivate = jasmine.createSpy('onWillActivate'));
        nonCoalescingBus.hook('active', onActive = jasmine.createSpy('onActive'));
        nonCoalescingBus.hook('willIdle', onWillIdle = jasmine.createSpy('onWillIdle'));
        nonCoalescingBus.hook('idle', onIdle = jasmine.createSpy('onIdle'));
      });

      it('emits all will-add hooks before any did-add hooks when pipe attaches a downstream', () => {
        const order: string[] = [];
        onWillAddListener.and.callFake((event) => order.push(`willAdd:${event}`));
        onAddListener.and.callFake((event) => order.push(`didAdd:${event}`));
        onWillActivate.and.callFake(() => order.push('willActivate'));
        onActive.and.callFake(() => order.push('active'));

        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);
        downstream.on('foo', otherEventHandler);

        nonCoalescingBus.pipe(downstream);

        expect(order).toEqual([
          'willActivate',
          'willAdd:foo',
          'didAdd:foo',
          'active',
          'willAdd:foo',
          'didAdd:foo'
        ]);
      });

      it('emits all will-remove hooks before any did-remove hooks when unpipe detaches a downstream', () => {
        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);
        downstream.on('foo', otherEventHandler);
        nonCoalescingBus.pipe(downstream);

        const order: string[] = [];
        onWillRemoveListener.and.callFake((event) => order.push(`willRemove:${event}`));
        onRemoveListener.and.callFake((event) => order.push(`didRemove:${event}`));
        onWillIdle.and.callFake(() => order.push('willIdle'));
        onIdle.and.callFake(() => order.push('idle'));

        nonCoalescingBus.unpipe(downstream);

        expect(order).toEqual([
          'willRemove:foo',
          'didRemove:foo',
          'willIdle',
          'willRemove:foo',
          'didRemove:foo',
          'idle'
        ]);
      });
    });

    describe('given coalesceDownstreamLifecycleEvents is enabled (default)', () => {
      const otherEventHandler = jasmine.createSpy('otherEventHandler');
      let coalescingBus: Strongbus.Bus<TestEventMap>;

      beforeEach(() => {
        coalescingBus = new Strongbus.Bus<TestEventMap>();
        coalescingBus.hook('willAddListener', onWillAddListener = jasmine.createSpy('onWillAddListener'));
        coalescingBus.hook('didAddListener', onAddListener = jasmine.createSpy('onAddListener'));
        coalescingBus.hook('willRemoveListener', onWillRemoveListener = jasmine.createSpy('onWillRemoveListener'));
        coalescingBus.hook('didRemoveListener', onRemoveListener = jasmine.createSpy('onRemoveListener'));
        coalescingBus.hook('willActivate', onWillActivate = jasmine.createSpy('onWillActivate'));
        coalescingBus.hook('active', onActive = jasmine.createSpy('onActive'));
        coalescingBus.hook('willIdle', onWillIdle = jasmine.createSpy('onWillIdle'));
        coalescingBus.hook('idle', onIdle = jasmine.createSpy('onIdle'));
      });

      it('emits one add-listener hook per event when pipe attaches a downstream', () => {
        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);
        downstream.on('foo', otherEventHandler);

        coalescingBus.pipe(downstream);

        expect(onWillAddListener).toHaveBeenCalledOnceWith('foo');
        expect(onAddListener).toHaveBeenCalledOnceWith('foo');
        expect(coalescingBus.getListenerCountFor('foo')).toBe(2);
        expect(onWillActivate).toHaveBeenCalled();
        expect(onActive).toHaveBeenCalled();
      });

      it('emits one remove-listener hook per event when unpipe detaches a downstream', () => {
        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);
        downstream.on('foo', otherEventHandler);
        coalescingBus.pipe(downstream);

        onWillRemoveListener.calls.reset();
        onRemoveListener.calls.reset();
        onWillIdle.calls.reset();
        onIdle.calls.reset();

        coalescingBus.unpipe(downstream);

        expect(onWillRemoveListener).toHaveBeenCalledOnceWith('foo');
        expect(onRemoveListener).toHaveBeenCalledOnceWith('foo');
        expect(onWillIdle).toHaveBeenCalled();
        expect(onIdle).toHaveBeenCalled();
      });

      it('does not coalesce incremental downstream listener changes after pipe', () => {
        const downstream = new DownstreamTestBus({});
        coalescingBus.pipe(downstream);

        downstream.on('foo', singleEventHandler);
        downstream.on('foo', otherEventHandler);

        expect(onWillAddListener).toHaveBeenCalledTimes(2);
        expect(onAddListener).toHaveBeenCalledTimes(2);
        expect(coalescingBus.getListenerCountFor('foo')).toBe(2);
      });

      it('preserves bracketed hook ordering when pipe attaches multiple listeners', () => {
        const order: string[] = [];
        onWillAddListener.and.callFake((event) => order.push(`willAdd:${event}`));
        onAddListener.and.callFake((event) => order.push(`didAdd:${event}`));
        onWillActivate.and.callFake(() => order.push('willActivate'));
        onActive.and.callFake(() => order.push('active'));

        const downstream = new DownstreamTestBus({});
        downstream.on('foo', singleEventHandler);
        downstream.on('foo', otherEventHandler);

        coalescingBus.pipe(downstream);

        expect(order).toEqual([
          'willActivate',
          'willAdd:foo',
          'didAdd:foo',
          'active'
        ]);
      });
    });
  });

  describe('listener lifecycle across pipes', () => {
    let seen: string[];

    function createBus(label: string): Strongbus.Bus<TestEventMap> {
      const piped = new Strongbus.Bus<TestEventMap>({name: label});
      piped.hook('didAddListener', (event) => seen.push(`${label}:didAdd:${event}`));
      piped.hook('didRemoveListener', (event) => seen.push(`${label}:didRemove:${event}`));
      return piped;
    }

    beforeEach(() => {
      seen = [];
    });

    it('reports a downstream\'s listeners being added and removed to the upstream', () => {
      const upstream = createBus('up');
      const downstream = createBus('down');
      upstream.pipe(downstream);

      downstream.on('foo', singleEventHandler).unsubscribe();

      expect(seen).toEqual(['down:didAdd:foo', 'up:didAdd:foo', 'down:didRemove:foo', 'up:didRemove:foo']);
    });

    it('reports wildcard listeners', () => {
      const upstream = createBus('up');
      const downstream = createBus('down');
      upstream.pipe(downstream);

      downstream.tap(eventSink);

      expect(seen).toContain(`up:didAdd:${Strongbus.WILDCARD}`);
    });

    it('reports through a chain to the first bus', () => {
      const [a, b, c] = ['a', 'b', 'c'].map(createBus);
      a.pipe(b);
      b.pipe(c);

      c.on('foo', singleEventHandler);

      expect(seen).toEqual(['c:didAdd:foo', 'b:didAdd:foo', 'a:didAdd:foo']);
      expect(a.hasListenersFor('foo')).toBe(true);
    });

    it('notifies the upstream after the downstream\'s own hooks, including ones added after the pipe', () => {
      const upstream = createBus('up');
      const downstream = new Strongbus.Bus<TestEventMap>();
      upstream.pipe(downstream);
      downstream.hook('didAddListener', () => seen.push('down:late hook'));

      downstream.on('foo', singleEventHandler);

      expect(seen).toEqual(['down:late hook', 'up:didAdd:foo']);
    });

    it('stops reporting once the pipe is removed', () => {
      const upstream = createBus('up');
      const downstream = createBus('down');
      upstream.pipe(downstream);
      upstream.unpipe(downstream);

      downstream.on('foo', singleEventHandler);

      expect(seen).toEqual(['down:didAdd:foo']);
    });

    it('stops reporting once the upstream clears its downstream pipes', () => {
      const upstream = createBus('up');
      const downstream = createBus('down');
      upstream.pipe(downstream);
      upstream.clear({scope: Strongbus.ListenerScope.DOWNSTREAM});

      downstream.on('foo', singleEventHandler);

      expect(seen).toEqual(['down:didAdd:foo']);
    });

    it('stops reporting once the downstream clears its upstream pipes', () => {
      const upstream = createBus('up');
      const downstream = createBus('down');
      upstream.pipe(downstream);
      downstream.clear({scope: Strongbus.ListenerScope.ANY});

      downstream.on('foo', singleEventHandler);

      expect(seen).toEqual(['down:didAdd:foo']);
    });

    it('reports the downstream\'s listeners going away when the downstream is destroyed', () => {
      const upstream = createBus('up');
      const downstream = new Strongbus.Bus<TestEventMap>();
      upstream.pipe(downstream);
      downstream.on('foo', singleEventHandler);
      seen.length = 0;

      downstream.destroy();

      expect(seen).toEqual(['up:didRemove:foo']);
      expect(upstream.hasListenersFor('foo')).toBe(false);
    });

    describe('with an incognito pipe', () => {
      it('does not report to the upstream', () => {
        const upstream = createBus('up');
        const downstream = createBus('down');
        upstream.pipe(downstream, {incognito: true});

        downstream.on('foo', singleEventHandler).unsubscribe();

        expect(seen).toEqual(['down:didAdd:foo', 'down:didRemove:foo']);
      });

      it('still reports to the downstream\'s other upstreams', () => {
        const visible = createBus('visible');
        const hidden = createBus('hidden');
        const downstream = new Strongbus.Bus<TestEventMap>();
        visible.pipe(downstream);
        hidden.pipe(downstream, {incognito: true});

        downstream.on('foo', singleEventHandler);

        expect(seen).toEqual(['visible:didAdd:foo']);
      });
    });

    describe('with several upstreams', () => {
      it('reports once per path through a diamond', () => {
        const [top, left, right, bottom] = ['top', 'left', 'right', 'bottom'].map(createBus);
        top.pipe(left);
        top.pipe(right);
        left.pipe(bottom);
        right.pipe(bottom);

        bottom.on('foo', singleEventHandler);

        expect(seen.filter((entry) => entry === 'top:didAdd:foo').length).toBe(2);
      });

      it('reports to each of 1,000 upstreams', () => {
        const downstream = new Strongbus.Bus<TestEventMap>();
        for(let i = 0; i < 1000; i++) {
          createBus(`up${i}`).pipe(downstream);
        }

        downstream.on('foo', singleEventHandler);

        expect(new Set(seen).size).toBe(1000);
      });

      it('does not notify an upstream that an earlier one unpiped during the same round', () => {
        const first = createBus('first');
        const second = createBus('second');
        const downstream = new Strongbus.Bus<TestEventMap>();
        first.pipe(downstream);
        second.pipe(downstream);
        first.hook('didAddListener', () => second.unpipe(downstream));

        downstream.on('foo', singleEventHandler);

        expect(seen).not.toContain('second:didAdd:foo');
      });

      it('keeps notifying the other upstreams when one upstream\'s hook throws', () => {
        const first = new Strongbus.Bus<TestEventMap>();
        first.hook('didAddListener', () => {
          throw new Error('boom');
        });
        const second = createBus('second');
        const downstream = new Strongbus.Bus<TestEventMap>();
        first.pipe(downstream);
        second.pipe(downstream);

        downstream.on('foo', singleEventHandler);

        expect(seen).toEqual(['second:didAdd:foo']);
      });
    });

    describe('when a lifecycle hook changes the graph', () => {
      it('reports a listener the upstream adds while the downstream is being attached', () => {
        const upstream = new Strongbus.Bus<TestEventMap>();
        const downstream = new Strongbus.Bus<TestEventMap>();
        downstream.on('foo', singleEventHandler);
        let added = false;
        upstream.hook('didAddListener', () => {
          if(!added) {
            added = true;
            downstream.on('bar', singleEventHandler);
          }
        });

        upstream.pipe(downstream);

        expect(upstream.getListenerCountFor('foo')).toBe(1);
        expect(upstream.getListenerCountFor('bar')).toBe(1);
      });

      it('lets a downstream pipe onward from inside its own listener hook', () => {
        const upstream = new Strongbus.Bus<TestEventMap>();
        const downstream = new Strongbus.Bus<TestEventMap>();
        upstream.pipe(downstream);
        downstream.hook('didAddListener', () => {
          downstream.pipe(() => true).pipe(new Strongbus.Bus<TestEventMap>());
        });

        downstream.on('foo', singleEventHandler);
        downstream.on('foo', eventSink);

        expect(upstream.getListenerCountFor('foo')).toBe(2);
      });
    });
  });

  describe('memory footprint', () => {
    it('costs a pipe less than 3 KB', () => {
      const unpiped = bytesRetainedPer(() => [new Strongbus.Bus<TestEventMap>(), new Strongbus.Bus<TestEventMap>()]);
      const piped = bytesRetainedPer(() => {
        const upstream = new Strongbus.Bus<TestEventMap>();
        const downstream = new Strongbus.Bus<TestEventMap>();
        upstream.pipe(downstream);
        return [upstream, downstream];
      });

      expect(piped - unpiped).toBeLessThan(3000);
    });
  });

  describe('#monitor', () => {
    let handleActiveChange: jasmine.Spy;

    beforeEach(() => {
      bus.monitor(handleActiveChange = jasmine.createSpy('handleActiveChange'));
    });

    describe('given the bus goes from 0 to 1 listeners', () => {
      it('invokes a callback with `true`', () => {
        bus.on('foo', singleEventHandler);
        expect(handleActiveChange).toHaveBeenCalledWith(true);
      });
    });

    describe('given the bus goes from 1 to 0 listeners', () => {
      it('invokes a callback with `false`', () => {
        const foosub = bus.on('foo', singleEventHandler);
        expect(handleActiveChange).toHaveBeenCalledWith(true);
        foosub();
        expect(handleActiveChange).toHaveBeenCalledWith(false);
      });
    });
  });

  describe('#hasListeners', () => {
    describe('given there are any event listeners on the instance', () => {
      it('returns true', () => {
        bus.tap(eventSink);
        expect(bus.hasListeners()).toBeTruthy();
      });
    });

    describe('given there are no listeners registered with the instance', () => {
      it('returns false', () => {
        expect(bus.hasListeners()).toBeFalsy();
      });
    });
  });

  describe('incognito', () => {
    let onWillAddListener: jasmine.Spy;
    let onWillRemoveListener: jasmine.Spy;
    let onAddListener: jasmine.Spy;
    let onRemoveListener: jasmine.Spy;
    let onWillActivate: jasmine.Spy;
    let onActive: jasmine.Spy;
    let onWillIdle: jasmine.Spy;
    let onIdle: jasmine.Spy;
    let onMonitor: jasmine.Spy;

    beforeEach(() => {
      bus.hook('willAddListener', onWillAddListener = jasmine.createSpy('onWillAddListener'));
      bus.hook('didAddListener', onAddListener = jasmine.createSpy('onAddListener'));
      bus.hook('willRemoveListener', onWillRemoveListener = jasmine.createSpy('onWillRemoveListener'));
      bus.hook('didRemoveListener', onRemoveListener = jasmine.createSpy('onRemoveListener'));
      bus.hook('willActivate', onWillActivate = jasmine.createSpy('onWillActivate'));
      bus.hook('active', onActive = jasmine.createSpy('onActive'));
      bus.hook('willIdle', onWillIdle = jasmine.createSpy('onWillIdle'));
      bus.hook('idle', onIdle = jasmine.createSpy('onIdle'));
      onMonitor = jasmine.createSpy('onMonitor');
      bus.monitor(onMonitor);
    });

    function expectNoMonitoringNoise(): void {
      expect(onWillAddListener).not.toHaveBeenCalled();
      expect(onAddListener).not.toHaveBeenCalled();
      expect(onWillRemoveListener).not.toHaveBeenCalled();
      expect(onRemoveListener).not.toHaveBeenCalled();
      expect(onWillActivate).not.toHaveBeenCalled();
      expect(onActive).not.toHaveBeenCalled();
      expect(onWillIdle).not.toHaveBeenCalled();
      expect(onIdle).not.toHaveBeenCalled();
      expect(onMonitor).not.toHaveBeenCalled();
      expect(bus.active).toBeFalse();
      expect(bus.hasListeners()).toBeFalse();
    }

    describe('own listeners', () => {
      it('delivers events without counting toward monitoring or default introspection', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (payload: string) => void;
        bus.on('foo', handleFoo, {incognito: true});

        expectNoMonitoringNoise();
        expect(bus.getListenerCount()).toBe(0);
        expect(bus.hasListenersFor('foo')).toBeFalse();
        expect(bus.getListenersFor('foo').size).toBe(0);

        bus.emit('foo', 'eagle');
        expect(handleFoo).toHaveBeenCalledWith('eagle');
      });

      it('excludes incognito handlers from forEach by default and includes them when asked', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (payload: string) => void;
        bus.on('foo', handleFoo, {incognito: true});

        const seenDefault: string[] = [];
        bus.forEach((event) => seenDefault.push(String(event)));
        expect(seenDefault).toEqual([]);

        const seenIncognito: string[] = [];
        bus.forEach((event) => seenIncognito.push(String(event)), {includeIncognito: true});
        expect(seenIncognito).toEqual(['foo']);
        expect(bus.hasListeners({includeIncognito: true})).toBeTrue();
        expect(bus.getListenerCount({includeIncognito: true})).toBe(1);
        expect(bus.getListenersFor('foo', {includeIncognito: true}).has(handleFoo)).toBeTrue();
        expect(bus.active).toBeFalse();
      });

      it('keeps the bus idle when only incognito listeners remain after a monitored listener leaves', () => {
        const monitored = jasmine.createSpy('monitored') as (payload: string) => void;
        const hidden = jasmine.createSpy('hidden') as (payload: string) => void;
        bus.on('foo', monitored);
        bus.on('foo', hidden, {incognito: true});

        expect(bus.active).toBeTrue();
        expect(bus.getListenerCount()).toBe(1);

        onWillRemoveListener.calls.reset();
        onRemoveListener.calls.reset();
        onWillIdle.calls.reset();
        onIdle.calls.reset();
        onMonitor.calls.reset();

        bus.off('foo', monitored);

        expect(onWillIdle).toHaveBeenCalled();
        expect(onIdle).toHaveBeenCalled();
        expect(onMonitor).toHaveBeenCalledWith(false);
        expect(bus.active).toBeFalse();
        expect(bus.hasListeners()).toBeFalse();

        bus.emit('foo', 'still-here');
        expect(hidden).toHaveBeenCalledWith('still-here');
      });

      it('does not idle when an incognito listener is removed while a monitored listener remains', () => {
        const monitored = jasmine.createSpy('monitored') as (payload: string) => void;
        const hidden = jasmine.createSpy('hidden') as (payload: string) => void;
        bus.on('foo', monitored);
        bus.on('foo', hidden, {incognito: true});

        onWillRemoveListener.calls.reset();
        onRemoveListener.calls.reset();
        onWillIdle.calls.reset();
        onIdle.calls.reset();
        onMonitor.calls.reset();

        bus.off('foo', hidden);

        expect(onWillRemoveListener).not.toHaveBeenCalled();
        expect(onRemoveListener).not.toHaveBeenCalled();
        expect(onWillIdle).not.toHaveBeenCalled();
        expect(onIdle).not.toHaveBeenCalled();
        expect(onMonitor).not.toHaveBeenCalled();
        expect(bus.active).toBeTrue();
        expect(bus.getListenerCount()).toBe(1);

        bus.emit('foo', 'eagle');
        expect(monitored).toHaveBeenCalledWith('eagle');
        expect(hidden).not.toHaveBeenCalled();
      });

      it('tears down an incognito on() registration via off without monitoring noise', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (payload: string) => void;
        bus.on('foo', handleFoo, {incognito: true});

        bus.off('foo', handleFoo);

        expectNoMonitoringNoise();
        bus.emit('foo', 'eagle');
        expect(handleFoo).not.toHaveBeenCalled();
      });

      it('keeps the first registration mode when on is called again with a different incognito flag', () => {
        const handleFoo = jasmine.createSpy('handleFoo') as (payload: string) => void;
        const sub1 = bus.on('foo', handleFoo);
        const sub2 = bus.on('foo', handleFoo, {incognito: true});

        expect(sub2).toBe(sub1);
        expect(bus.active).toBeTrue();
        expect(bus.getListenerCount()).toBe(1);

        onWillAddListener.calls.reset();
        onAddListener.calls.reset();

        const handleBar = jasmine.createSpy('handleBar') as (payload: boolean) => void;
        const sub3 = bus.on('bar', handleBar, {incognito: true});
        const sub4 = bus.on('bar', handleBar);

        expect(sub4).toBe(sub3);
        expect(bus.hasListenersFor('bar')).toBeFalse();
        expect(bus.hasListenersFor('bar', {includeIncognito: true})).toBeTrue();
        expect(bus.active).toBeTrue(); // still active from foo
      });

      it('supports once, any, and tap with {incognito: true}', () => {
        const handleOnce = jasmine.createSpy('handleOnce') as (payload: string) => void;
        const handleAny = jasmine.createSpy('handleAny');
        const handlePipe = jasmine.createSpy('handlePipe');

        bus.once('foo', handleOnce, {incognito: true});
        bus.any(['bar', 'baz'], handleAny, {incognito: true});
        bus.tap(handlePipe, {incognito: true});

        expectNoMonitoringNoise();

        bus.emit('foo', 'one');
        bus.emit('bar', true);
        bus.emit('baz', 3);

        expect(handleOnce).toHaveBeenCalledWith('one');
        expect(handleAny).toHaveBeenCalledWith('bar', true);
        expect(handleAny).toHaveBeenCalledWith('baz', 3);
        expect(handlePipe).toHaveBeenCalled();
        expect(bus.active).toBeFalse();
      });

      it('still invokes logger thresholds for incognito own listeners', () => {
        const logger: Logger = {
          info: jasmine.createSpy('info'),
          warn: jasmine.createSpy('warn'),
          error: jasmine.createSpy('error'),
          debug: jasmine.createSpy('debug')
        };
        bus = new Strongbus.Bus<TestEventMap>({
          name: 'incognito-thresholds',
          thresholds: {info: 2, warn: Infinity, error: Infinity},
          logger
        });

        bus.on('foo', () => undefined, {incognito: true});
        bus.on('foo', () => undefined, {incognito: true});

        expect(logger.info).toHaveBeenCalled();
      });
    });

    describe('pipe(bus, {incognito: true})', () => {
      it('forwards events without coupling target listeners into src monitoring', () => {
        const target = new Strongbus.Bus<TestEventMap>();
        const handleFoo = jasmine.createSpy('handleFoo') as (payload: string) => void;

        bus.pipe(target, {incognito: true});
        target.on('foo', handleFoo);

        expectNoMonitoringNoise();
        expect(target.active).toBeTrue();
        expect(bus.hasListeners({scope: Strongbus.ListenerScope.DOWNSTREAM})).toBeFalse();

        bus.emit('foo', 'eagle');
        expect(handleFoo).toHaveBeenCalledWith('eagle');
      });

      it('does not count multi-layer listeners under an incognito pipe link', () => {
        const mid = new Strongbus.Bus<TestEventMap>();
        const leaf = new Strongbus.Bus<TestEventMap>();
        const handleFoo = jasmine.createSpy('handleFoo') as (payload: string) => void;

        bus.pipe(mid, {incognito: true});
        // explicit filter required for passthrough across mid (inbound + outbound bridge).
        mid.pipe(Strongbus.ASSUMED_SOUND_EDGE).pipe(leaf);
        leaf.on('foo', handleFoo);

        expect(bus.active).toBeFalse();
        expect(bus.hasListeners()).toBeFalse();
        expect(mid.active).toBeTrue();
        expect(leaf.active).toBeTrue();

        bus.emit('foo', 'eagle');
        expect(handleFoo).toHaveBeenCalledWith('eagle');
      });

      it('still couples a normal pipe alongside an incognito pipe', () => {
        const hidden = new Strongbus.Bus<TestEventMap>();
        const counted = new Strongbus.Bus<TestEventMap>();
        hidden.on('foo', () => undefined);
        counted.on('bar', () => undefined);

        bus.pipe(hidden, {incognito: true});
        expect(bus.active).toBeFalse();
        expect(bus.hasListenersFor('foo')).toBeFalse();

        bus.pipe(counted);
        expect(bus.active).toBeTrue();
        expect(bus.hasListenersFor('bar')).toBeTrue();
        expect(bus.hasListenersFor('foo')).toBeFalse();
        expect(bus.hasListenersFor('foo', {includeIncognito: true})).toBeTrue();
      });

      it('stops forwarding on unpipe without detach lifecycle noise for an incognito link', () => {
        const target = new Strongbus.Bus<TestEventMap>();
        const handleFoo = jasmine.createSpy('handleFoo') as (payload: string) => void;
        bus.pipe(target, {incognito: true});
        target.on('foo', handleFoo);

        onWillRemoveListener.calls.reset();
        onRemoveListener.calls.reset();
        onWillIdle.calls.reset();
        onIdle.calls.reset();
        onMonitor.calls.reset();

        bus.unpipe(target);
        bus.emit('foo', 'eagle');

        expect(handleFoo).not.toHaveBeenCalled();
        expect(onWillRemoveListener).not.toHaveBeenCalled();
        expect(onRemoveListener).not.toHaveBeenCalled();
        expect(onWillIdle).not.toHaveBeenCalled();
        expect(onIdle).not.toHaveBeenCalled();
        expect(onMonitor).not.toHaveBeenCalled();
        expect(target.active).toBeTrue();
      });
    });

    describe('next / scan', () => {
      it('awaits next without activating the bus when incognito', async () => {
        const pending = bus.next('foo', {incognito: true});

        expectNoMonitoringNoise();

        bus.emit('foo', 'eagle');
        await expectAsync(pending).toBeResolvedTo({event: 'foo', payload: 'eagle'});
      });

      it('awaits next with a rejection trigger without activating when incognito', async () => {
        const pending = bus.next('foo', 'bar', {incognito: true});

        expectNoMonitoringNoise();

        bus.emit('bar', true);
        await expectAsync(pending).toBeRejected();
        expect(bus.active).toBeFalse();
      });

      it('scans without activating the bus when incognito', async () => {
        const pending = bus.scan('foo', (resolve) => {
          if(resolve.trigger.type === 'event' && resolve.trigger.event === 'foo') {
            resolve(resolve.trigger.payload);
          }
        }, {incognito: true, eager: false, pool: false});

        expectNoMonitoringNoise();

        bus.emit('foo', 'eagle');
        await expectAsync(pending).toBeResolvedTo('eagle');
        expect(bus.active).toBeFalse();
      });

      it('does not pool scanners across different incognito modes', async () => {
        const evaluator: Scanner.Evaluator<string, TestEventMap> = (resolve) => {
          if(resolve.trigger.type === 'event' && resolve.trigger.event === 'foo') {
            resolve(resolve.trigger.payload);
          }
        };

        const monitored = bus.scan('foo', evaluator, {eager: false, pool: true});
        monitored.catch((): void => undefined);
        expect(bus.active).toBeTrue();

        onWillAddListener.calls.reset();
        onAddListener.calls.reset();
        onMonitor.calls.reset();

        const hidden = bus.scan('foo', evaluator, {incognito: true, eager: false, pool: true});
        hidden.catch((): void => undefined);
        // a separate subscription is required; joining the monitored pool would
        // incorrectly leave the hidden waiters on a monitored listener (or vice versa).
        expect(bus.getListenerCount({includeIncognito: true})).toBeGreaterThan(1);

        monitored.cancel();
        hidden.cancel();
      });
    });

    describe('given incognito and stacked registrations', () => {
      beforeEach(() => {
        bus = new Strongbus.Bus<TestEventMap>({
          duplicateSubscriptionStrategy: Strongbus.DuplicateSubscriptionStrategy.EventEmitter
        });
      });

      it('counts each registration, excluding incognito ones unless asked', () => {
        const stacked = (): void => undefined;
        bus.on('foo', stacked);
        bus.on('foo', stacked);
        bus.on('bar', () => null, {incognito: true});
        bus.tap(() => null);

        const own = {scope: Strongbus.ListenerScope.OWN};
        expect(bus.getListenerCount(own)).toBe(3);
        expect(bus.getListenerCount({...own, includeIncognito: true})).toBe(4);
        expect(bus.getListenerCountFor('foo', own)).toBe(2);
        expect(bus.getListenerCountFor('bar', own)).toBe(0);
        expect(bus.getListenerCountFor('bar', {...own, includeIncognito: true})).toBe(1);
        expect(bus.hasListenersFor('bar')).toBeFalse();
        expect(bus.hasListenersFor('bar', {includeIncognito: true})).toBeTrue();
      });

      it('keeps the first registration\'s incognito state when the same handler is stacked the other way', () => {
        const fn = (): void => undefined;
        const hiddenFirst = bus.on('foo', fn, {incognito: true});
        const visibleSecond = bus.on('foo', fn);
        expect(bus.getListenerCountFor('foo')).toBe(0);
        expect(bus.getListenerCountFor('foo', {includeIncognito: true})).toBe(1);
        hiddenFirst();
        expect(bus.getListenerCountFor('foo', {includeIncognito: true})).toBe(1);
        visibleSecond();
        expect(bus.getListenerCountFor('foo', {includeIncognito: true})).toBe(0);

        const visibleFirst = bus.on('foo', fn);
        const hiddenSecond = bus.on('foo', fn, {incognito: true});
        expect(bus.getListenerCountFor('foo')).toBe(2);
        visibleFirst();
        hiddenSecond();
        expect(bus.getListenerCountFor('foo', {includeIncognito: true})).toBe(0);
        expect(bus.hasListeners({includeIncognito: true})).toBeFalse();
      });

      it('returns to zero once everything is released', () => {
        const stacked = (): void => undefined;
        bus.on('foo', stacked);
        bus.on('foo', stacked);
        bus.on('bar', () => null, {incognito: true});

        bus.clear({includeIncognito: true});

        expect(bus.getListenerCount({includeIncognito: true})).toBe(0);
        expect(bus.hasListeners({includeIncognito: true})).toBeFalse();
      });
    });
  });

  describe('#getListener', () => {
    let bus2: DownstreamTestBus;

    beforeEach(() => {
      bus2 = new DownstreamTestBus({emulateListenerCount: true});
    });

    describe('given there are event listeners on the instance', () => {
      beforeEach(() => {
        bus.on('foo', singleEventHandler);
      });

      describe('and the instance has no downstreams', () => {
        it('lists the listeners on the instance', () => {
          expect(combinedListenersToMap(bus)).toEqual(new Map([[
            'foo', new Set([singleEventHandler])
          ]]));
          bus.tap(eventSink);
          expect(bus.getListenersFor('foo')).toEqual(new Set([singleEventHandler]));
          expect(bus.getListenersFor('*').size).toEqual(1); // will be an anonymous wrapper around `onEveryEvent`
        });
      });

      describe('and the instance has downstreams with no listeners', () => {
        it("lists the instance's listeners", () => {
          bus.pipe(bus2);
          expect(combinedListenersToMap(bus)).toEqual(new Map([[
            'foo', new Set([singleEventHandler])
          ]]));
        });
      });

      describe('and the instance has downstreams with listeners', () => {
        it("lists the instance's listeners and the downstream listeners", () => {
          bus.pipe(bus2);
          bus2.on('foo', eventSink);
          expect(combinedListenersToMap(bus)).toEqual(new Map([[
            'foo', new Set([singleEventHandler, eventSink])
          ]]));
        });
      });
    });

    describe('given there are no event listeners on the instance', () => {
      describe('and the instance has downstreams with listeners', () => {
        it('lists the downstream listeners', () => {
          bus.pipe(bus2);
          bus2.on('foo', eventSink);
          expect(combinedListenersToMap(bus)).toEqual(new Map([[
            'foo', new Set([eventSink])
          ]]));
        });
      });

      describe('and the instance has downstreams with no listeners', () => {
        it('lists no listeners', () => {
          bus.pipe(bus2);
          expect(bus.getEventCount()).toEqual(0);
        });
      });

      describe('and the instance has no downstreams', () => {
        it('lists no listeners', () => {
          expect(bus.getEventCount()).toEqual(0);
        });
      });
    });

    describe('given listeners change between lookups', () => {
      it('reflects listeners added on the instance', () => {
        bus.on('foo', singleEventHandler);
        expect(bus.getEventCount()).toEqual(1);
        bus.on('bar', singleEventHandler);
        expect(bus.getEventCount()).toEqual(2);
      });

      it('reflects listeners removed from the instance', () => {
        bus.on('foo', singleEventHandler);
        const sub = bus.on('bar', singleEventHandler);
        expect(bus.getEventCount()).toEqual(2);
        sub.unsubscribe();
        expect(bus.getEventCount()).toEqual(1);
      });

      describe('given the instance has downstreams', () => {
        beforeEach(() => {
          bus.pipe(bus2);
        });

        it('reflects listeners added on a downstream', () => {
          bus.on('foo', singleEventHandler);
          expect(bus.getEventCount()).toEqual(1);
          bus2.on('bar', singleEventHandler);
          expect(bus.getEventCount()).toEqual(2);
        });

        it('reflects listeners removed from a downstream', () => {
          bus.on('foo', singleEventHandler);
          const sub = bus2.on('bar', singleEventHandler);
          expect(bus.getEventCount()).toEqual(2);
          sub.unsubscribe();
          expect(bus.getEventCount()).toEqual(1);
        });
      });
    });
  });

  describe('#getOwnListener', () => {
    let bus2: DownstreamTestBus;

    beforeEach(() => {
      bus2 = new DownstreamTestBus({emulateListenerCount: true});
    });

    describe('given there are event listeners on the instance', () => {
      beforeEach(() => {
        bus.on('foo', singleEventHandler);
      });

      describe('and the instance has no downstreams', () => {
        it("lists the instance's listeners", () => {
          expect(ownListenersToMap(bus)).toEqual(new Map([[
            'foo', new Set([singleEventHandler])
          ]]));
          bus.tap(eventSink);
          expect(bus.getListenersFor('foo', {scope: Strongbus.ListenerScope.OWN})).toEqual(new Set([singleEventHandler]));
          expect(bus.getListenersFor('*', {scope: Strongbus.ListenerScope.OWN}).size).toEqual(1); // will be an anonymous wrapper around `onEveryEvent`
        });
      });

      describe('and the instance has downstreams with no listeners', () => {
        it("lists the instance's listeners", () => {
          bus.pipe(bus2);
          expect(ownListenersToMap(bus)).toEqual(new Map([[
            'foo', new Set([singleEventHandler])
          ]]));
        });
      });

      describe('and the instance has downstreams with listeners', () => {
        it("lists only the instance's listeners", () => {
          bus.pipe(bus2);
          bus2.on('foo', eventSink);
          expect(ownListenersToMap(bus)).toEqual(new Map([[
            'foo', new Set([singleEventHandler])
          ]]));
        });
      });
    });

    describe('given there are no event listeners on the instance', () => {
      describe('and the instance has downstreams with listeners', () => {
        it('lists no listeners', () => {
          bus.pipe(bus2);
          bus2.on('foo', eventSink);
          expect(bus.getEventCount({scope: Strongbus.ListenerScope.OWN})).toEqual(0);
        });
      });

      describe('and the instance has downstreams with no listeners', () => {
        it('lists no listeners', () => {
          bus.pipe(bus2);
          expect(bus.getEventCount({scope: Strongbus.ListenerScope.OWN})).toEqual(0);
        });
      });

      describe('and the instance has no downstreams', () => {
        it('lists no listeners', () => {
          expect(bus.getEventCount({scope: Strongbus.ListenerScope.OWN})).toEqual(0);
        });
      });
    });

    describe('given own listeners change between lookups', () => {
      it('reflects listeners added on the instance', () => {
        bus.on('foo', singleEventHandler);
        expect(bus.getEventCount({scope: Strongbus.ListenerScope.OWN})).toEqual(1);
        bus.on('bar', singleEventHandler);
        expect(bus.getEventCount({scope: Strongbus.ListenerScope.OWN})).toEqual(2);
      });

      it('is unaffected by downstream listener changes', () => {
        bus.pipe(bus2);
        bus.on('foo', singleEventHandler);
        expect(bus.getEventCount({scope: Strongbus.ListenerScope.OWN})).toEqual(1);
        bus2.on('bar', singleEventHandler);
        expect(bus.getEventCount({scope: Strongbus.ListenerScope.OWN})).toEqual(1);
      });
    });
  });

  describe('#getListenerCountFor', () => {
    describe('given an instance has no listeners registered for an event', () => {
      it('returns 0', () => {
        bus.destroy();
        expect(bus.getListenerCountFor('foo')).toBe(0);
      });

      describe('given an instance has downstreams registered for an event', () => {
        it('returns a positive count', () => {
          bus.destroy();
          const bus2 = new DownstreamTestBus({emulateListenerCount: true});
          bus.pipe(bus2);
          bus2.on('foo', () => {return; });
          expect(bus.getListenerCountFor('foo')).toBeGreaterThan(0);
        });
      });
    });

    describe('given an instance has listeners registered for an event', () => {
      it('returns a positive count', () => {
        bus.destroy();
        const handleFoo = (payload: string) => {return; };
        bus.on('foo', handleFoo);

        expect(bus.getListenerCountFor('foo')).toBe(1);
      });
    });
  });

  describe('#getOwnListenerCount', () => {
    describe('given an instance has no listeners registered for an event', () => {
      it('returns 0', () => {
        bus.destroy();
        expect(bus.getListenerCountFor('foo', {scope: Strongbus.ListenerScope.OWN})).toBe(0);
      });

      describe('given an instance has downstreams registered for an event', () => {
        it('returns 0', () => {
          bus.destroy();
          const bus2 = new DownstreamTestBus({emulateListenerCount: true});
          bus.pipe(bus2);
          bus2.on('foo', () => {return; });
          expect(bus.getListenerCountFor('foo', {scope: Strongbus.ListenerScope.OWN})).toBe(0);
        });
      });
    });

    describe('given an instance has listeners registered for an event', () => {
      it('returns a positive count', () => {
        bus.destroy();
        const handleFoo = (payload: string) => {return; };
        bus.on('foo', handleFoo);

        expect(bus.getListenerCountFor('foo', {scope: Strongbus.ListenerScope.OWN})).toBe(1);
      });
    });
  });

  describe('#getDownstreamListenerCount', () => {
    describe('given an instance has no downstream listeners for an event', () => {
      it('returns 0', () => {
        bus.destroy();
        expect(bus.getListenerCountFor('foo', {scope: Strongbus.ListenerScope.DOWNSTREAM})).toBe(0);
      });

      describe('given an instance has only own listeners for an event', () => {
        it('returns 0', () => {
          bus.destroy();
          bus.on('foo', () => undefined);
          expect(bus.getListenerCountFor('foo', {scope: Strongbus.ListenerScope.DOWNSTREAM})).toBe(0);
        });
      });
    });

    describe('given a piped downstream has listeners for an event', () => {
      it('returns a positive count', () => {
        bus.destroy();
        const bus2 = new DownstreamTestBus({emulateListenerCount: true});
        bus.pipe(bus2);
        bus2.on('foo', () => undefined);
        expect(bus.getListenerCountFor('foo', {scope: Strongbus.ListenerScope.DOWNSTREAM})).toBeGreaterThan(0);
      });
    });
  });

  describe('#getListenerCount', () => {
    describe('given an instance has no downstreams', () => {
      it('counts listeners for the instance', () => {
        bus.on('foo', singleEventHandler);
        bus.on('bar', () => ({}));

        expect(bus.getListenerCount()).toEqual(2);
      });
    });

    describe('given an instance has downstreams', () => {
      let bus2: DownstreamTestBus;
      beforeEach(() => {
        bus2 = new DownstreamTestBus({emulateListenerCount: true});
        bus.pipe(bus2);
      });

      describe('and a downstream has listeners', () => {
        it('counts listeners for the instance and its downstreams', () => {
          bus.on('foo', singleEventHandler);
          bus.on('bar', () => ({}));
          bus2.on('foo', singleEventHandler);

          expect(bus.getListenerCount()).toEqual(3);
        });
      });

      describe('and downstreams have no listeners', () => {
        it('counts listeners for the instance and its downstreams', () => {
          bus.on('foo', singleEventHandler);
          bus.on('bar', () => ({}));

          expect(bus.getListenerCount()).toEqual(2);
        });
      });
    });
  });

  describe('#getListenerCount', () => {
    describe('given an instance has no downstreams', () => {
      it('counts listeners for the instance', () => {
        const sub1 = bus.on('foo', singleEventHandler);
        const sub2 = bus.on('bar', () => ({}));

        expect(bus.getListenerCount()).toEqual(2);
        sub1.unsubscribe();
        expect(bus.getListenerCount()).toEqual(1);
        sub2.unsubscribe();
        expect(bus.getListenerCount()).toEqual(0);
      });
    });

    describe('given an instance has downstreams', () => {
      let bus2: DownstreamTestBus;
      beforeEach(() => {
        bus2 = new DownstreamTestBus({emulateListenerCount: true});
        bus.pipe(bus2);
      });

      describe('and a downstream has listeners', () => {
        it('counts listeners for the instance and its downstreams', () => {
          const sub1 = bus.on('foo', singleEventHandler);
          const sub2 = bus.on('bar', () => ({}));
          const sub3 = bus2.on('foo', singleEventHandler);

          expect(bus.getListenerCount()).toEqual(3);
          sub1.unsubscribe();
          expect(bus.getListenerCount()).toEqual(2);
          sub2.unsubscribe();
          expect(bus.getListenerCount()).toEqual(1);
          sub3.unsubscribe();
          expect(bus.getListenerCount()).toEqual(0);
          sub1.unsubscribe();
          expect(bus.getListenerCount()).toEqual(0);
        });
      });

      describe('and downstreams have no listeners', () => {
        it('counts listeners for the instance and its downstreams', () => {
          bus.on('foo', singleEventHandler);
          bus.on('bar', () => ({}));

          expect(bus.getListenerCount()).toEqual(2);
        });
      });
    });
  });

  describe('#clear', () => {
    it('removes all event listeners, including incognito ones', () => {
      bus.on('foo', singleEventHandler);
      bus.once('bar', singleEventHandler);
      bus.any(['foo', 'baz'], eventSink);
      bus.tap(eventSink);
      bus.on('baz', singleEventHandler, {incognito: true});

      bus.clear();
      bus.emit('foo', 'x');
      bus.emit('bar', true);
      bus.emit('baz', 1);

      expect(singleEventHandler).not.toHaveBeenCalled();
      expect(eventSink).not.toHaveBeenCalled();
      expect(bus.getListenerCount({includeIncognito: true})).toBe(0);
    });

    describe('given handlers that mix kinds', () => {
      const first = (): void => undefined;
      const second = (): void => undefined;

      beforeEach(() => {
        bus.once('foo', first);
        bus.on('bar', second);
        bus.on('baz', first);
      });

      it('releases kind by kind, and handlers within a kind in the order they first subscribed to anything', () => {
        const released: string[] = [];
        bus.hook('didRemoveListener', (event) => released.push(String(event)));

        bus.clear();

        expect(released).toEqual(['baz', 'bar', 'foo']);
      });

      it('releases in the same order on destroy', () => {
        const released: string[] = [];
        bus.hook('didRemoveListener', (event) => released.push(String(event)));

        bus.destroy();

        expect(released).toEqual(['baz', 'bar', 'foo']);
      });
    });

    it('keeps lifecycle hooks, which see the removals and later additions', () => {
      const didRemoveListener = jasmine.createSpy('didRemoveListener');
      const didAddListener = jasmine.createSpy('didAddListener');
      const onIdle = jasmine.createSpy('idle');
      bus.on('foo', singleEventHandler);
      bus.hook('didRemoveListener', didRemoveListener);
      bus.hook('didAddListener', didAddListener);
      bus.hook('idle', onIdle);

      bus.clear();
      expect(didRemoveListener).toHaveBeenCalledWith('foo');
      expect(onIdle).toHaveBeenCalled();
      expect(bus.active).toBeFalse();

      bus.on('bar', singleEventHandler);
      expect(didAddListener).toHaveBeenCalledWith('bar');
    });

    it('severs downstream edges and stops counting downstream listeners', () => {
      const downstream = new Strongbus.Bus<TestEventMap>();
      downstream.on('foo', singleEventHandler);
      bus.pipe(downstream);
      expect(bus.active).toBeTrue();

      bus.clear();
      bus.emit('foo', 'x');

      expect(singleEventHandler).not.toHaveBeenCalled();
      expect(bus.getListenerCount()).toBe(0);
      expect(bus.active).toBeFalse();
    });

    it('severs upstream edges', () => {
      const upstream = new Strongbus.Bus<TestEventMap>();
      bus.on('foo', singleEventHandler);
      upstream.pipe(bus);

      bus.clear();
      bus.on('foo', singleEventHandler);
      upstream.emit('foo', 'x');

      expect(singleEventHandler).not.toHaveBeenCalled();
      expect(upstream.getListenerCount()).toBe(0);
    });

    it('cancels pending next and scan promises', async () => {
      const evaluator = (): void => undefined;
      const pending = [
        bus.next('foo'),
        bus.scan('foo', evaluator),
        bus.scan('bar', evaluator, {pool: false}),
        bus.scan('baz', evaluator, {timeout: 10000})
      ];

      bus.clear();

      for(const p of pending) {
        await expectAsync(p).toBeRejected();
      }
    });

    it('does not leave an orphaned pooled scanner for later scans', async () => {
      const evaluator: Scanner.Evaluator<string, TestEventMap> = (resolve, reject) => {
        if(resolve.trigger.type === 'event' && resolve.trigger.event === 'foo') {
          resolve(resolve.trigger.payload as string);
        }
      };
      const first = bus.scan('foo', evaluator);
      bus.clear();
      await expectAsync(first).toBeRejected();

      const second = bus.scan('foo', evaluator);
      bus.emit('foo', 'x');
      await expectAsync(second).toBeResolvedTo('x');
    });

    describe('options', () => {
      let upstream: Strongbus.Bus<TestEventMap>;
      let downstream: Strongbus.Bus<TestEventMap>;
      let ownHandler: jasmine.Spy;
      let downstreamHandler: jasmine.Spy;

      async function isPending(p: Promise<unknown>): Promise<boolean> {
        const pending = Symbol('pending');
        const winner = await Promise.race([p.catch((): void => undefined), sleep(5).then(() => pending)]);
        return winner === pending;
      }

      beforeEach(() => {
        upstream = new Strongbus.Bus<TestEventMap>();
        downstream = new Strongbus.Bus<TestEventMap>();
        ownHandler = jasmine.createSpy('ownHandler');
        downstreamHandler = jasmine.createSpy('downstreamHandler');
        downstream.on('foo', downstreamHandler);
      });

      describe('given scope is OWN', () => {
        it('removes own listeners and cancels next/scan, keeping pipe edges in both directions', async () => {
          bus.on('foo', ownHandler);
          bus.pipe(downstream);
          upstream.pipe(bus);
          const next = bus.next('bar');

          bus.clear({scope: Strongbus.ListenerScope.OWN});
          await expectAsync(next).toBeRejected();
          bus.emit('foo', 'local');

          expect(ownHandler).not.toHaveBeenCalled();
          expect(downstreamHandler).toHaveBeenCalledWith('local');

          bus.on('foo', singleEventHandler);
          upstream.emit('foo', 'from upstream');
          expect(singleEventHandler).toHaveBeenCalledWith('from upstream');
        });
      });

      describe('given scope is DOWNSTREAM', () => {
        it('severs downstream edges only, keeping own listeners, next/scan, and upstream edges', async () => {
          bus.on('foo', ownHandler);
          bus.pipe(downstream);
          upstream.pipe(bus);
          const next = bus.next('bar');

          bus.clear({scope: Strongbus.ListenerScope.DOWNSTREAM});
          bus.emit('foo', 'local');
          upstream.emit('foo', 'from upstream');

          expect(ownHandler.calls.allArgs()).toEqual([['local'], ['from upstream']]);
          expect(downstreamHandler).not.toHaveBeenCalled();
          expect(await isPending(next)).toBeTrue();
          next.cancel();
        });
      });

      describe('given includeIncognito is false', () => {
        it('leaves incognito listeners, next/scan, and pipe edges in place', async () => {
          const incognitoHandler = jasmine.createSpy('incognitoHandler');
          const incognitoDownstreamHandler = jasmine.createSpy('incognitoDownstreamHandler');
          const incognitoDownstream = new Strongbus.Bus<TestEventMap>();
          incognitoDownstream.on('foo', incognitoDownstreamHandler);
          const incognitoUpstream = new Strongbus.Bus<TestEventMap>();

          bus.on('foo', ownHandler);
          bus.on('foo', incognitoHandler, {incognito: true});
          bus.pipe(downstream);
          bus.pipe(incognitoDownstream, {incognito: true});
          upstream.pipe(bus);
          incognitoUpstream.pipe(bus, {incognito: true});
          const next = bus.next('bar');
          const incognitoNext = bus.next('bar', {incognito: true});
          const incognitoScan = bus.scan('bar', (resolve) => {
            if(resolve.trigger.type === 'event') {
              resolve(resolve.trigger.payload);
            }
          }, {incognito: true});

          bus.clear({includeIncognito: false});
          await expectAsync(next).toBeRejected();
          bus.emit('foo', 'local');
          upstream.emit('foo', 'from upstream');
          incognitoUpstream.emit('foo', 'from incognito upstream');

          expect(ownHandler).not.toHaveBeenCalled();
          expect(downstreamHandler).not.toHaveBeenCalled();
          expect(incognitoHandler.calls.allArgs()).toEqual([['local'], ['from incognito upstream']]);
          expect(incognitoDownstreamHandler).toHaveBeenCalledOnceWith('local');

          bus.emit('bar', true);
          await expectAsync(incognitoNext).toBeResolvedTo({event: 'bar', payload: true});
          await expectAsync(incognitoScan).toBeResolvedTo(true);
        });
      });
    });

    it('leaves the bus usable and not destroyed', () => {
      bus.clear();
      bus.on('foo', singleEventHandler);
      bus.emit('foo', 'x');

      expect(singleEventHandler).toHaveBeenCalledWith('x');
      expect(bus.destroyed).toBeFalse();
    });

    describe('given onUseAfterDestroy is set and the bus is destroyed', () => {
      it('silently does nothing', () => {
        const logger = jasmine.createSpyObj<Logger>('logger', ['info', 'warn', 'error', 'debug']);
        bus = new Strongbus.Bus<TestEventMap>({logger, onUseAfterDestroy: 'throw'});
        bus.destroy();

        expect(() => bus.clear()).not.toThrow();
        expect(logger.error).not.toHaveBeenCalled();
      });
    });
  });

  describe('#destroy', () => {
    it('removes all event listeners, triggering proper lifecycle events', () => {
      const onUnhandledEvent = jasmine.createSpy('onUnhandledEvent');
      bus = new Strongbus.Bus({onUnhandledEvent});
      const willRemoveListenerSpy = jasmine.createSpy('willRemoveListener');
      const didRemoveListenerSpy = jasmine.createSpy('didRemoveListener');
      bus.on('foo', singleEventHandler);
      bus.hook('willRemoveListener', willRemoveListenerSpy);
      bus.hook('didRemoveListener', didRemoveListenerSpy);
      bus.tap(eventSink);

      bus.emit('foo', null);
      expect(singleEventHandler).toHaveBeenCalled();
      singleEventHandler.calls.reset();
      eventSink.calls.reset();

      bus.destroy();

      expect(willRemoveListenerSpy).toHaveBeenCalledWith('foo');
      expect(didRemoveListenerSpy).toHaveBeenCalledWith('foo');
      expect(bus.getListenerCountFor('foo')).toBe(0);
      bus.emit('foo', null);
      expect(singleEventHandler).not.toHaveBeenCalled();
      expect(eventSink).not.toHaveBeenCalled();
      expect(onUnhandledEvent).toHaveBeenCalled();
    });

    it('removes all hooks', () => {
      const didAddListenerSpy = jasmine.createSpy('onAddListener');
      bus.hook('didAddListener', didAddListenerSpy);
      bus.on('foo', singleEventHandler);
      expect(didAddListenerSpy).toHaveBeenCalledWith('foo');
      didAddListenerSpy.calls.reset();

      bus.destroy();
      bus.on('foo', singleEventHandler);
      expect(didAddListenerSpy).not.toHaveBeenCalled();
    });

    it('clears all downstreams', () => {
      const bus2 = new DownstreamTestBus({});
      bus2.on('foo', singleEventHandler);
      bus2.tap(eventSink);

      bus.pipe(bus2);

      bus.emit('foo', null);
      expect(singleEventHandler).toHaveBeenCalled();
      expect(eventSink).toHaveBeenCalled();
      singleEventHandler.calls.reset();
      eventSink.calls.reset();

      bus.destroy();
      bus.emit('foo', null);
      expect(singleEventHandler).not.toHaveBeenCalled();
      expect(eventSink).not.toHaveBeenCalled();
    });

    describe('given the bus is piped into by an upstream', () => {
      let upstream: Strongbus.Bus<TestEventMap>;
      let onUnhandledEvent: jasmine.Spy;

      beforeEach(() => {
        onUnhandledEvent = jasmine.createSpy('onUnhandledEvent');
        upstream = new Strongbus.Bus<TestEventMap>();
        bus = new Strongbus.Bus<TestEventMap>({onUnhandledEvent});
        bus.on('foo', singleEventHandler);
      });

      it('stops the upstream from forwarding to it', () => {
        upstream.pipe(bus);
        bus.destroy();

        expect(upstream.emit('foo', 'x')).toBeFalse();
        expect(onUnhandledEvent).not.toHaveBeenCalled();
      });

      it('detaches an incognito pipe too', () => {
        upstream.pipe(bus, {incognito: true});
        bus.destroy();

        upstream.emit('foo', 'x');
        expect(onUnhandledEvent).not.toHaveBeenCalled();
      });

      it('leaves the upstream unaffected by listeners added later', () => {
        upstream.pipe(bus);
        bus.destroy();
        bus.on('foo', singleEventHandler);

        expect(upstream.getListenerCount()).toBe(0);
        expect(upstream.active).toBeFalse();
      });
    });

    describe('while teardown is running', () => {
      let logger: jasmine.SpyObj<Logger>;

      beforeEach(() => {
        logger = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
      });

      ([undefined, 'warn', 'throw'] as const).forEach((onUseAfterDestroy) => {
        describe(`given onUseAfterDestroy is ${onUseAfterDestroy}`, () => {
          beforeEach(() => {
            bus = new Strongbus.Bus<TestEventMap>({name: 'Destroying', logger, onUseAfterDestroy});
          });

          it('is not reentrant, and retains the outer reason', () => {
            const willDestroy = jasmine.createSpy('willDestroy').and.callFake(() => bus.destroy('inner'));
            bus.hook('willDestroy', willDestroy);
            bus.on('foo', singleEventHandler);

            bus.destroy('outer');

            expect(willDestroy).toHaveBeenCalledTimes(1);
            expect(bus.destroyed).toBeTrue();
            const {message} = StrongbusLogMessages.useAfterDestroy(bus.name, 'on', 'outer');
            if(onUseAfterDestroy === 'throw') {
              expect(() => bus.on('foo', singleEventHandler)).toThrowError(message);
            } else if(onUseAfterDestroy === 'warn') {
              bus.on('foo', singleEventHandler);
              expect(logger.warn).toHaveBeenCalledWith(jasmine.objectContaining({message}));
            }
          });

          it('ignores guarded subscription methods called from willDestroy hooks, logging at debug', () => {
            const downstream = new Strongbus.Bus<TestEventMap>();
            const upstream = new Strongbus.Bus<TestEventMap>();
            const lifecycleSpy = jasmine.createSpy('lifecycle');
            bus.hook('willDestroy', () => {
              bus.on('foo', singleEventHandler);
              bus.tap(eventSink);
              bus.hook('error', lifecycleSpy);
              bus.monitor(lifecycleSpy);
              bus.pipe(downstream);
              upstream.pipe(bus);
            });

            expect(() => bus.destroy()).not.toThrow();

            expect(bus.getListenerCount()).toBe(0);
            expect(downstream.getListenerCount()).toBe(0);
            expect(upstream.getListenerCount()).toBe(0);
            ['on', 'tap', 'hook', 'monitor', 'pipe', `${upstream.name}.pipe`].forEach((method) => {
              expect(logger.debug).toHaveBeenCalledWith(StrongbusLogMessages.useDuringDestroy(bus.name, method));
            });
          });

          it('returns already-canceled next/scan promises from willDestroy hooks', async () => {
            let next: Promise<unknown>;
            let scan: Promise<unknown>;
            bus.hook('willDestroy', () => {
              next = bus.next('foo');
              scan = bus.scan('foo', () => undefined);
            });

            bus.destroy();

            await expectAsync(next).toBeRejected();
            await expectAsync(scan).toBeRejected();
            expect(bus.getListenerCount()).toBe(0);
            expect(logger.debug).toHaveBeenCalledWith(StrongbusLogMessages.useDuringDestroy(bus.name, 'next'));
            expect(logger.debug).toHaveBeenCalledWith(StrongbusLogMessages.useDuringDestroy(bus.name, 'scan'));
          });

          it('still emits from willDestroy hooks to attached downstreams', () => {
            const downstream = new Strongbus.Bus<TestEventMap>();
            downstream.on('foo', singleEventHandler);
            bus.pipe(downstream);
            bus.hook('willDestroy', () => bus.emit('foo', 'last words'));

            bus.destroy();

            expect(singleEventHandler).toHaveBeenCalledOnceWith('last words');
          });
        });
      });
    });
  });

  describe('#destroyed', () => {
    it('is false before destroy', () => {
      expect(bus.destroyed).toBeFalse();
    });

    it('is true after destroy, with or without a reason', () => {
      const other = new Strongbus.Bus<TestEventMap>();
      bus.destroy();
      other.destroy('owner disposed');
      expect(bus.destroyed).toBeTrue();
      expect(other.destroyed).toBeTrue();
    });

    it('is still false inside willDestroy hooks', () => {
      let observed: boolean;
      bus.hook('willDestroy', () => {
        observed = bus.destroyed;
      });
      bus.destroy();
      expect(observed).toBeFalse();
    });
  });

  describe('options.onUseAfterDestroy', () => {
    let logger: jasmine.SpyObj<Logger>;
    let onUnhandledEvent: jasmine.Spy;
    let downstream: Strongbus.Bus<TestEventMap>;

    function guardedBus(onUseAfterDestroy: Strongbus.Options['onUseAfterDestroy']): Strongbus.Bus<TestEventMap> {
      return new Strongbus.Bus<TestEventMap>({name: 'Guarded', logger, onUnhandledEvent, onUseAfterDestroy});
    }

    async function isPending(p: Promise<unknown>): Promise<boolean> {
      const pending = Symbol('pending');
      const winner = await Promise.race([p.catch((): void => undefined), sleep(5).then(() => pending)]);
      return winner === pending;
    }

    beforeEach(() => {
      logger = jasmine.createSpyObj('logger', ['info', 'warn', 'error', 'debug']);
      onUnhandledEvent = jasmine.createSpy('onUnhandledEvent');
      downstream = new Strongbus.Bus<TestEventMap>();
      downstream.on('foo', singleEventHandler);
    });

    describe('given onUseAfterDestroy is false (default)', () => {
      it('runs methods on a destroyed bus as before, without logging', () => {
        bus = guardedBus(undefined);
        bus.destroy();

        bus.on('foo', singleEventHandler);
        bus.emit('foo', 'x');

        expect(singleEventHandler).toHaveBeenCalledWith('x');
        expect(bus.getListenerCount()).toBe(1);
        expect(logger.warn).not.toHaveBeenCalled();
      });
    });

    describe('given onUseAfterDestroy is a LogLevel', () => {
      beforeEach(() => {
        bus = guardedBus('warn');
      });

      it('does not interfere before destroy', () => {
        bus.on('foo', singleEventHandler);
        bus.emit('foo', 'x');

        expect(singleEventHandler).toHaveBeenCalledWith('x');
        expect(logger.warn).not.toHaveBeenCalled();
      });

      describe('and the bus is destroyed', () => {
        beforeEach(() => {
          bus.destroy();
        });

        function expectLogged(method: string): void {
          expect(logger.warn).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.useAfterDestroy(bus.name, method, undefined)
          );
          expect(logger.warn.calls.mostRecent().args[0].code).toBe(Strongbus.StrongbusLogCode.UseAfterDestroy);
        }

        function expectInertSubscription(sub: Strongbus.Subscription): void {
          expect(bus.getListenerCount()).toBe(0);
          expect(() => sub()).not.toThrow();
          expect(() => sub.unsubscribe()).not.toThrow();
        }

        it('#emit returns false without dispatching or logging', () => {
          expect(bus.emit('foo', 'x')).toBeFalse();
          expect(onUnhandledEvent).not.toHaveBeenCalled();
          expect(logger.warn).not.toHaveBeenCalled();
        });

        it('#destroy returns without logging', () => {
          bus.destroy('again');
          expect(bus.destroyed).toBeTrue();
          expect(logger.warn).not.toHaveBeenCalled();
        });

        it('#on logs and returns an inert Subscription', () => {
          expectInertSubscription(bus.on('foo', singleEventHandler));
          expectLogged('on');
        });

        it('#once logs and returns an inert Subscription', () => {
          expectInertSubscription(bus.once('foo', singleEventHandler));
          expectLogged('once');
        });

        it('#any logs and returns an inert Subscription', () => {
          expectInertSubscription(bus.any(['foo', 'bar'], eventSink));
          expectLogged('any');
        });

        it('#tap logs and returns an inert Subscription', () => {
          expectInertSubscription(bus.tap(eventSink));
          expectLogged('tap');
        });

        it('#off logs and returns', () => {
          bus.off('foo', singleEventHandler);
          expectLogged('off');
        });

        it('#hook logs and returns an inert Subscription', () => {
          expectInertSubscription(bus.hook('didAddListener', eventSink));
          expectLogged('hook');
        });

        it('#monitor logs and returns an inert Subscription', () => {
          expectInertSubscription(bus.monitor(eventSink));
          expectLogged('monitor');
        });

        it('#pipe(bus) logs and returns the downstream without linking it', () => {
          expect(bus.pipe(downstream)).toBe(downstream);
          expect(bus.getListenerCount()).toBe(0);
          expectLogged('pipe');
        });

        it('#pipe(predicate) logs once and returns a handle that does not link', () => {
          const handle = bus.pipe(() => true);
          expect(handle.pipe(downstream)).toBe(downstream);
          expect(bus.getListenerCount()).toBe(0);
          expectLogged('pipe');
        });

        it('#unpipe logs and returns', () => {
          bus.unpipe(downstream);
          expectLogged('unpipe');
        });

        it('#next logs and returns a pending CancelablePromise', async () => {
          const p = bus.next('foo');
          expectLogged('next');
          expect(await isPending(p)).toBeTrue();
          p.cancel();
          await expectAsync(p).toBeRejected();
        });

        it('#scan logs and returns a pending CancelablePromise', async () => {
          const evaluator = jasmine.createSpy('evaluator');
          const p = bus.scan('foo', evaluator);
          expectLogged('scan');
          expect(evaluator).not.toHaveBeenCalled();
          expect(await isPending(p)).toBeTrue();
          p.cancel();
          await expectAsync(p).toBeRejected();
        });

        it('does not affect introspection', () => {
          expect(bus.destroyed).toBeTrue();
          expect(bus.active).toBeFalse();
          expect(bus.hasListeners()).toBeFalse();
          expect(bus.getListenerCount()).toBe(0);
          expect(bus.getListeners().size).toBe(0);
          expect(bus.getEventCount()).toBe(0);
          expect(bus.hasListenersFor('foo')).toBeFalse();
          expect(bus.getListenerCountFor('foo')).toBe(0);
          expect(bus.getListenersFor('foo').size).toBe(0);
          bus.forEach(() => undefined);
          expect(logger.warn).not.toHaveBeenCalled();
        });
      });

      it('includes the destroy reason in the log', () => {
        bus.destroy('owner disposed');
        bus.on('foo', singleEventHandler);
        expect(logger.warn).toHaveBeenCalledOnceWith(
          StrongbusLogMessages.useAfterDestroy(bus.name, 'on', 'owner disposed')
        );
        expect(logger.warn.calls.mostRecent().args[0].message).toContain('owner disposed');
      });

      it('logs a FilteredPipeHandle created before destroy and piped after', () => {
        const handle = bus.pipe(() => true);
        bus.destroy();
        expect(handle.pipe(downstream)).toBe(downstream);
        expect(bus.getListenerCount()).toBe(0);
        expect(logger.warn).toHaveBeenCalledOnceWith(
          StrongbusLogMessages.useAfterDestroy(bus.name, 'pipe', undefined)
        );
      });

      describe('and a live bus pipes into the destroyed bus', () => {
        let live: Strongbus.Bus<TestEventMap>;

        beforeEach(() => {
          live = new Strongbus.Bus<TestEventMap>();
          bus.destroy();
        });

        function expectLoggedOnTarget(): void {
          expect(logger.warn).toHaveBeenCalledOnceWith(
            StrongbusLogMessages.useAfterDestroy(bus.name, `${live.name}.pipe`, undefined)
          );
        }

        it('logs on the destroyed bus and does not link', () => {
          expect(live.pipe(bus)).toBe(bus);
          live.emit('foo', 'x');

          expectLoggedOnTarget();
          expect(onUnhandledEvent).not.toHaveBeenCalled();
        });

        it('logs through a FilteredPipeHandle and does not link', () => {
          expect(live.pipe(() => true).pipe(bus)).toBe(bus);
          live.emit('foo', 'x');

          expectLoggedOnTarget();
          expect(onUnhandledEvent).not.toHaveBeenCalled();
        });
      });
    });

    describe('given onUseAfterDestroy is false and a live bus pipes into a destroyed bus', () => {
      it('links as before', () => {
        bus = guardedBus(false);
        bus.destroy();
        const live = new Strongbus.Bus<TestEventMap>();

        live.pipe(bus);
        live.emit('foo', 'x');

        expect(onUnhandledEvent).toHaveBeenCalledWith('foo', 'x');
        expect(logger.warn).not.toHaveBeenCalled();
      });
    });

    describe('given onUseAfterDestroy is \'throw\'', () => {
      beforeEach(() => {
        bus = guardedBus('throw');
      });

      it('throws the log message and code, without logging', () => {
        bus.destroy();
        const {message, code} = StrongbusLogMessages.useAfterDestroy(bus.name, 'on', undefined);
        expect(() => bus.on('foo', singleEventHandler)).toThrow(jasmine.objectContaining({message, code}));
        expect(bus.getListenerCount()).toBe(0);
        expect(logger.error).not.toHaveBeenCalled();
      });

      for(const method of ['next', 'scan'] as const) {
        it(`#${method} returns a rejected promise instead of throwing`, async () => {
          bus.destroy();
          const {message, code} = StrongbusLogMessages.useAfterDestroy(bus.name, method, undefined);
          let p: Promise<unknown>;
          expect(() => {
            p = method === 'next' ? bus.next('foo') : bus.scan('foo', () => undefined);
          }).not.toThrow();
          await expectAsync(p).toBeRejectedWith(jasmine.objectContaining({message, code}));
        });
      }

      it('includes the destroy reason', () => {
        bus.destroy('owner disposed');
        expect(() => bus.on('foo', singleEventHandler)).toThrowError(/on\(\) invoked after destroy \(reason: owner disposed\)/);
      });

      it('does not throw from #emit or #destroy', () => {
        bus.destroy();
        expect(bus.emit('foo', 'x')).toBeFalse();
        expect(() => bus.destroy()).not.toThrow();
        expect(onUnhandledEvent).not.toHaveBeenCalled();
      });

      it('throws when a live bus pipes into the destroyed bus', () => {
        bus.destroy();
        const live = new Strongbus.Bus<TestEventMap>();
        const {message, code} = StrongbusLogMessages.useAfterDestroy(bus.name, `${live.name}.pipe`, undefined);
        expect(() => live.pipe(bus)).toThrow(jasmine.objectContaining({message, code}));
      });

      it('does not throw from introspection', () => {
        bus.destroy();
        expect(() => bus.getListenerCount()).not.toThrow();
        expect(bus.destroyed).toBeTrue();
      });
    });
  });

  describe('Reserved events', () => {
    describe('given the wildcard (*) event is manually raised', () => {
      it('raises an error', () => {
        bus.tap(eventSink);
        const shouldThrow = () => bus.emit('*' as any, 'eagle');

        expect(shouldThrow).toThrow();
      });
    });
  });

  describe('unsubscribe function return values (Subscription)s', () => {
    describe('given it is invoked multiple times', () => {
      it('only invokes lifecycle methods once', () => {
        const onWillRemoveListener = jasmine.createSpy('willRemoveListener');
        const onDidRemoveListener = jasmine.createSpy('didAddListener');
        const onWillIdle = jasmine.createSpy('willIdle');
        const onIdle = jasmine.createSpy('idle');
        bus.hook('willRemoveListener', onWillRemoveListener);
        bus.hook('didRemoveListener', onDidRemoveListener);
        bus.hook('willIdle', onWillIdle);
        bus.hook('idle', onIdle);

        const unsub = bus.on('foo', singleEventHandler);

        unsub();

        expect(onWillRemoveListener).toHaveBeenCalled();
        expect(onDidRemoveListener).toHaveBeenCalled();
        expect(onWillIdle).toHaveBeenCalled();
        expect(onIdle).toHaveBeenCalled();

        onWillRemoveListener.calls.reset();
        onDidRemoveListener.calls.reset();
        onWillIdle.calls.reset();
        onIdle.calls.reset();

        unsub();

        expect(onWillRemoveListener).not.toHaveBeenCalled();
        expect(onDidRemoveListener).not.toHaveBeenCalled();
        expect(onWillIdle).not.toHaveBeenCalled();
        expect(onIdle).not.toHaveBeenCalled();
      });
    });
  });

  describe('#next', () => {
    let onResolve: jasmine.Spy;
    let onReject: jasmine.Spy;

    beforeEach(() => {
      onResolve = jasmine.createSpy('onResolve');
      onReject = jasmine.createSpy('onReject');

      // uncomment the following and note the type error
      // because the sets of resolving and rejecting events aren't disjoint

      // bus.next('foo', 'foo');
      // bus.next('foo', ['foo']);
      // bus.next(['foo'], 'foo');
      // bus.next('*', 'foo');
      // bus.next('*', ['foo']);
    });

    describe('given both resolving and rejecting events', () => {
      beforeEach(() => {
        const p = bus.next('foo', 'bar');
        p.then(onResolve).catch(onReject);
        expect(onResolve).not.toHaveBeenCalled();
        expect(onReject).not.toHaveBeenCalled();
      });

      describe('when the resolving event is raised', () => {
        it('resolves the promise', async () => {
          bus.emit('foo', 'FOO!');
          await sleep(1);
          expect(onReject).not.toHaveBeenCalled();
          expect(onResolve).toHaveBeenCalledWith({event: 'foo', payload: 'FOO!'});
          onResolve.calls.reset();
          bus.emit('foo', 'BAR!');
          expect(onResolve).not.toHaveBeenCalled();
          expect(onReject).not.toHaveBeenCalled();
        });

        it('unsubscribes from the event source', () => {
          expect(combinedListenerEvents(bus)).toEqual(['foo', 'bar']);
          bus.emit('foo', 'FOO!');
          expect(combinedListenerEvents(bus)).toEqual([]);
        });
      });

      describe('when the rejecting event is raised', () => {
        beforeEach(() => {
          const p = bus.next('foo', 'bar');
          p.then(onResolve).catch(onReject);
          expect(onResolve).not.toHaveBeenCalled();
          expect(onReject).not.toHaveBeenCalled();
        });

        it('rejects the promise', async () => {
          bus.emit('bar', true);
          await sleep(1);
          expect(onResolve).not.toHaveBeenCalled();
          expect(onReject).toHaveBeenCalled();
          onReject.calls.reset();
          bus.emit('bar', false);
          expect(onResolve).not.toHaveBeenCalled();
          expect(onReject).not.toHaveBeenCalled();
        });

        it('unsubscribes from the event source', () => {
          expect(combinedListenerEvents(bus)).toEqual(['foo', 'bar']);
          bus.emit('bar', true);
          expect(combinedListenerEvents(bus)).toEqual([]);
        });
      });
    });

    describe('given only the resolving event', () => {
      beforeEach(() => {
        const p = bus.next('foo');
        p.then(onResolve).catch(onReject);
        expect(onResolve).not.toHaveBeenCalled();
        expect(onReject).not.toHaveBeenCalled();
      });

      describe('when the resolving event is raised', () => {
        it('resolves the promise', async () => {
          bus.emit('foo', 'FOO!');
          await sleep(1);
          expect(onReject).not.toHaveBeenCalled();
          expect(onResolve).toHaveBeenCalledWith({event: 'foo', payload: 'FOO!'});
          onResolve.calls.reset();
          bus.emit('foo', 'BAR!');
          expect(onResolve).not.toHaveBeenCalled();
          expect(onReject).not.toHaveBeenCalled();
        });

        it('unsubscribes from the event source', () => {
          expect(combinedListenerEvents(bus)).toEqual(['foo']);
          bus.emit('foo', 'FOO!');
          expect(combinedListenerEvents(bus)).toEqual([]);
        });
      });
    });

    describe('given the promise is canceled', () => {
      it('unsubscribes from the event source', async () => {
        const p = bus.next('foo');
        p.then(onResolve).catch(onReject);
        expect(combinedListenerEvents(bus)).toEqual(['foo']);
        p.cancel();
        await sleep(1);
        expect(onReject).toHaveBeenCalled();
        expect(combinedListenerEvents(bus)).toEqual([]);
      });
    });

    describe('given the resolving event is every event in the map', () => {
      it('resolves on any event with the triggering event and payload', async () => {
        const p1 = bus.next(ALL_TEST_EVENTS);
        p1.then(onResolve);
        bus.emit('baz', 3);
        await sleep(1);
        expect(onResolve).toHaveBeenCalledWith({event: 'baz', payload: 3});
        onResolve.calls.reset();
        const p2 = bus.next(ALL_TEST_EVENTS);
        p2.then(onResolve);
        bus.emit('foo', 'FOO!');
        await sleep(1);
        expect(onResolve).toHaveBeenCalledWith({event: 'foo', payload: 'FOO!'});
      });
    });

    describe('given an array of resolving events', () => {
      it('resolves on any of the events in the array with the triggering event and payload', async () => {
        const p1 = bus.next(['bar', 'baz']);
        p1.then(onResolve);
        bus.emit('baz', 5);
        await sleep(1);
        expect(onResolve).toHaveBeenCalledWith({event: 'baz', payload: 5});
        onResolve.calls.reset();
        const p2 = bus.next(['foo', 'baz']);
        p2.then(onResolve);
        bus.emit('foo', 'FOO!');
        await sleep(1);
        expect(onResolve).toHaveBeenCalledWith({event: 'foo', payload: 'FOO!'});
      });
    });

    describe('given an array of rejecting events', () => {
      it('rejects on any of the events in the array', async () => {
        const p1 = bus.next('foo', ['bar', 'baz']);
        p1.catch(onReject);
        bus.emit('baz', 2);
        await sleep(1);
        expect(onReject).toHaveBeenCalled();
        onReject.calls.reset();
        const p2 = bus.next('bar', ['foo', 'baz']);
        p2.catch(onReject);
        bus.emit('foo', 'FOO!');
        await sleep(1);
        expect(onReject).toHaveBeenCalled();
      });
    });

    describe('given the bus is destroyed', () => {
      it('rejects the promise', async () => {
        const p = bus.next('foo');
        p.then(onResolve).catch(onReject);
        bus.destroy();
        await sleep(1);
        expect(onReject).toHaveBeenCalled();
        expect(combinedListenerEvents(bus)).toEqual([]);
      });
    });
  });

  describe('#scan', () => {
    let onResolve: jasmine.Spy;
    let onReject: jasmine.Spy;

    beforeEach(() => {
      onResolve = jasmine.createSpy('onResolve');
      onReject = jasmine.createSpy('onReject');
    });

    describe('given an evaluation resolves when triggered', () => {
      describe('using multi-arity syntax for evaluator', () => {
        it('resolves the promise', async () => {
          let hasFoo: boolean = false;
          const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
            if(hasFoo) {
              resolve(true);
            }
          };
          const p = bus.scan({
            evaluator,
            trigger: 'foo'
          });

          p.then(onResolve).catch(onReject);

          bus.emit('foo', 'FOO!');

          expect(onResolve).not.toHaveBeenCalled();
          expect(onReject).not.toHaveBeenCalled();

          hasFoo = true;

          bus.emit('foo', 'FOO!');
          await sleep(1);
          expect(onResolve).toHaveBeenCalledWith(true);
          onResolve.calls.reset();

          bus.emit('foo', 'FOO!');
          await sleep(1);
          expect(onResolve).not.toHaveBeenCalled();

          expect(combinedListenerEvents(bus)).toEqual([]);
        });
      });

      describe('using single-arity object argument syntax for evaluator', () => {
        let onTrigger: jasmine.Spy;

        beforeEach(() => {
          onTrigger = jasmine.createSpy('onTrigger');
        });

        it('resolves the promise', async () => {
          let hasFoo: boolean = false;
          const evaluator = ({resolve, trigger}: Scanner.Resolver<boolean>) => {
            onTrigger(trigger);
            if(hasFoo) {
              resolve(true);
            }
          };
          const p = bus.scan({
            evaluator,
            trigger: 'foo'
          });

          expect(onTrigger).toHaveBeenCalledWith({
            type: 'eager',
            event: null,
            payload: null
          });

          p.then(onResolve).catch(onReject);

          bus.emit('foo', 'FOO!');

          expect(onTrigger).toHaveBeenCalledWith({
            type: 'event',
            event: 'foo',
            payload: 'FOO!'
          });
          onTrigger.calls.reset();

          expect(onResolve).not.toHaveBeenCalled();
          expect(onReject).not.toHaveBeenCalled();

          hasFoo = true;

          bus.emit('foo', 'BAR!');
          expect(onTrigger).toHaveBeenCalledWith({
            type: 'event',
            event: 'foo',
            payload: 'BAR!'
          });
          onTrigger.calls.reset();

          await sleep(1);
          expect(onResolve).toHaveBeenCalledWith(true);
          onResolve.calls.reset();

          bus.emit('foo', 'FOO!');
          expect(onTrigger).not.toHaveBeenCalled();
          await sleep(1);
          expect(onResolve).not.toHaveBeenCalled();

          expect(combinedListenerEvents(bus)).toEqual([]);
        });
      });
    });

    describe('given an evaluation rejects when triggered', () => {
      it('rejects the promise', async () => {
        let hasFoo: boolean = false;
        const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
          if(hasFoo) {
            reject(new Error('unexpected foo'));
          }
        };
        const p = bus.scan({
          evaluator,
          trigger: 'foo'
        });

        p.then(onResolve).catch(onReject);

        bus.emit('foo', 'FOO!');

        expect(onResolve).not.toHaveBeenCalled();
        expect(onReject).not.toHaveBeenCalled();

        hasFoo = true;

        bus.emit('foo', 'FOO!');
        await sleep(1);
        expect(onReject).toHaveBeenCalled();
        onReject.calls.reset();

        bus.emit('foo', 'FOO!');
        await sleep(1);
        expect(onReject).not.toHaveBeenCalled();

        expect(combinedListenerEvents(bus)).toEqual([]);
      });
    });

    describe('given the bus is destroyed', () => {
      describe("and the evaluator's last invocation resolves", () => {
        it('resolves the promise', async () => {
          let hasFoo: boolean = false;
          const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
            if(hasFoo) {
              resolve(true);
            }
          };
          const p = bus.scan({
            evaluator,
            trigger: 'foo'
          });

          p.then(onResolve).catch(onReject);

          hasFoo = true;
          bus.destroy();

          await sleep(1);
          expect(onResolve).toHaveBeenCalledWith(true);
        });
      });

      describe("and the evaluator's last invocation rejects", () => {
        it("rejects the promise with the evaluator's error", async () => {
          let hasFoo: boolean = false;
          const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
            if(hasFoo) {
              reject(new Error('unexpected foo'));
            }
          };
          const p = bus.scan({
            evaluator,
            trigger: 'foo'
          });

          p.then(onResolve).catch(onReject);

          hasFoo = true;
          bus.destroy();

          await sleep(1);
          const rejection = onReject.calls.mostRecent().args[0];
          expect(rejection.message).toEqual('unexpected foo');
        });
      });

      describe("and the evaluator's last invocation neither resolves or rejects", () => {
        it('rejects the promise with a cancelation error', async () => {
          const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
            // doing nothing in the evaluator
            return;
          };
          const p = bus.scan({
            evaluator,
            trigger: 'foo'
          });

          p.then(onResolve).catch(onReject);

          bus.destroy();

          await sleep(1);
          const rejection = onReject.calls.mostRecent().args[0];
          expect(rejection).toEqual('All Scannables have been destroyed');
        });
      });
    });

    describe('given the evaluation condition is already in the resolution state (eager evaluation)', () => {
      it('resolves the promise without waiting for an event', async () => {
        const hasFoo: boolean = true;
        const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
          if(hasFoo) {
            resolve(true);
          }
        };
        const p = bus.scan({
          evaluator,
          trigger: 'foo'
        });

        p.then(onResolve);
        await sleep(1);

        expect(onResolve).toHaveBeenCalledWith(true);

      });
    });

    describe('and params.eager=false', () => {
      it('does not resolve the promise until it receives an event triggering evaluation', async () => {
        const hasFoo: boolean = true;
        const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
          if(hasFoo) {
            resolve(true);
          }
        };
        const p = bus.scan({
          evaluator,
          trigger: 'foo',
          eager: false
        });

        p.then(onResolve);
        await sleep(1);

        expect(onResolve).not.toHaveBeenCalled();

        bus.emit('foo', 'FOO!');
        await sleep(1);

        expect(onResolve).toHaveBeenCalledWith(true);
      });
    });

    describe('Scanner pooling', () => {
      describe('given multiple scan invocations in which params.evaluator and params.eager are the same', () => {
        describe('given params.trigger is the same single event', () => {
          it('returns the same promise object', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: 'foo'
            });
            const p2 = bus.scan({
              evaluator,
              trigger: 'foo'
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeTrue();
          });
        });

        describe('given params.trigger is the same vector of events in the same order', () => {
          it('returns the same promise object', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: ['foo', 'bar']
            });
            const p2 = bus.scan({
              evaluator,
              trigger: ['foo', 'bar']
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeTrue();
          });
        });

        describe('given params.trigger is the same vector of events in a different order', () => {
          it('returns the same promise object', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: ['foo', 'bar']
            });
            const p2 = bus.scan({
              evaluator,
              trigger: ['bar', 'foo']
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeTrue();
          });
        });

        describe('given params.trigger is a subset of an existing vector of events', () => {
          it('returns the same promise object', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: ['foo', 'bar']
            });
            const p2 = bus.scan({
              evaluator,
              trigger: ['bar']
            });
            const p3 = bus.scan({
              evaluator,
              trigger: 'foo'
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeTrue();
            expect((p2 as any)[INTERNAL_PROMISE] === (p3 as any)[INTERNAL_PROMISE]).toBeTrue();
          });
        });

        describe('given params.trigger is a subset of an existing wildcard scan', () => {
          it('returns the same promise object', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: '*'
            });
            const p2 = bus.scan({
              evaluator,
              trigger: ['bar']
            });
            const p3 = bus.scan({
              evaluator,
              trigger: 'foo'
            });
            const p4 = bus.scan({
              evaluator,
              trigger: ['foo', 'bar']
            });
            const p5 = bus.scan({
              evaluator,
              trigger: '*'
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeTrue();
            expect((p2 as any)[INTERNAL_PROMISE] === (p3 as any)[INTERNAL_PROMISE]).toBeTrue();
            expect((p3 as any)[INTERNAL_PROMISE] === (p4 as any)[INTERNAL_PROMISE]).toBeTrue();
            expect((p4 as any)[INTERNAL_PROMISE] === (p5 as any)[INTERNAL_PROMISE]).toBeTrue();
          });
        });
      });

      describe('given params.trigger is NOT subset of an existing trigger', () => {
        it('returns different promise objects', () => {
          const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
            // doing nothing in the evaluator
            return;
          };

          const p1 = bus.scan({
            evaluator,
            trigger: ['foo', 'bar']
          });
          const p2 = bus.scan({
            evaluator,
            trigger: ['bar', 'baz']
          });
          const p3 = bus.scan({
            evaluator,
            trigger: '*'
          });

          expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeFalse();
          expect((p1 as any)[INTERNAL_PROMISE] === (p3 as any)[INTERNAL_PROMISE]).toBeFalse();
          expect((p2 as any)[INTERNAL_PROMISE] === (p3 as any)[INTERNAL_PROMISE]).toBeFalse();
        });
      });

      describe('given params.trigger is the wildcard', () => {
        describe('and a pooled scanner exists for the wildcard already', () => {
          it('returns the same promise object', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: '*'
            });

            const p2 = bus.scan({
              evaluator,
              trigger: '*'
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeTrue();
          });
        });
      });

      describe('given a pooled scanner is settled', () => {
        describe('and another scan is invoked with the same parameters that created the pooled scanner', () => {
          it('a new pooled scanner is created', async () => {
            let criteria: boolean = false;
            const evaluator = (resolve: Scanner.Resolver<boolean>) => {
              if(criteria) {
                resolve(criteria);
              }
            };

            const p1 = bus.scan({
              evaluator,
              trigger: 'foo'
            });

            criteria = true;
            bus.emit('foo', null);

            await p1;

            const p2 = bus.scan({
              evaluator,
              trigger: 'foo'
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeFalse();
          });
        });
      });

      describe('given an scan invocation is canceled', () => {
        it('only rejects the canceled invocation, not all scans in the pool', async () => {
          let criteria: boolean = false;
          const evaluator = (resolve: Scanner.Resolver<boolean>) => {
            if(criteria) {
              resolve(criteria);
            }
          };

          const resolveSpy = jasmine.createSpy('resolve');
          const rejectSpy = jasmine.createSpy('reject');

          const p1 = bus.scan({
            evaluator,
            trigger: '*'
          });
          p1.then(resolveSpy);

          const p2 = bus.scan({
            evaluator,
            trigger: '*'
          });
          p2.catch(rejectSpy);

          p2.cancel('test');
          criteria = true;
          bus.emit('foo', null);

          await parallel([p1, p2]);

          expect(resolveSpy).toHaveBeenCalledWith(true);
          expect(rejectSpy).toHaveBeenCalledWith('test');

        });
      });

      describe('given params.pool=false', () => {
        it('does not return the same promise object', () => {
          const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
            // doing nothing in the evaluator
            return;
          };

          const p1 = bus.scan({
            evaluator,
            trigger: '*',
            pool: false
          });

          const p2 = bus.scan({
            evaluator,
            trigger: '*'
          });

          expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeFalse();
        });
      });
    });

    describe('Scanner teardown (unpooled)', () => {
      let s: CancelablePromise<any>;
      let spy: jasmine.Spy;
      let condition: 'success'|'failure';

      beforeEach(() => {
        condition = undefined;
        spy = jasmine.createSpy('evaluator');
        s = bus.scan({
          trigger: 'foo',
          evaluator: (resolve, reject) => {
            spy();
            if(condition === 'success') {
              resolve(null);
            } else if(condition === 'failure') {
              reject();
            }
          },
          eager: true
        });
      });

      describe('given a Scanner has resolved', () => {
        describe('and the trigger event is emitted again', () => {
          it('does not invoke the evaluator again', async () => {
            expect(spy).toHaveBeenCalledTimes(1);  // eager
            await expectAsync(s).toBePending();
            condition = 'success';
            bus.emit('foo', null);
            await expectAsync(s).toBeResolved();
            expect(spy).withContext('when resolved').toHaveBeenCalledTimes(2);
            // trigger event again
            bus.emit('foo', null);
            await sleep(1);
            expect(spy).withContext('event triggered later').toHaveBeenCalledTimes(2);
          });
        });

        describe('and the scannable is destroyed', () => {
          it('does not invoke the evaluator again', async () => {
            expect(spy).toHaveBeenCalledTimes(1); // eager
            await expectAsync(s).toBePending();
            condition = 'success';
            bus.emit('foo', null);
            await expectAsync(s).toBeResolved();
            expect(spy).withContext('when resolved').toHaveBeenCalledTimes(2);

            bus.destroy();
            await sleep(1);
            expect(spy).withContext('once destroyed').toHaveBeenCalledTimes(2);
          });
        });

        describe('and the scanner is canceled', () => {
          it('does not invoke the evaluator again', async () => {
            expect(spy).toHaveBeenCalledTimes(1);  // eager
            await expectAsync(s).toBePending();
            condition = 'success';
            bus.emit('foo', null);
            await expectAsync(s).toBeResolved();
            expect(spy).withContext('when resolved').toHaveBeenCalledTimes(2);

            s.cancel();
            await sleep(1);
            expect(spy).withContext('event triggered later').toHaveBeenCalledTimes(2);
          });
        });
      });

      describe('given a Scanner has rejected', () => {
        describe('and the trigger event is emitted again', () => {
          it('does not invoke the evaluator again', async() => {
            expect(spy).toHaveBeenCalledTimes(1); // eager
            await expectAsync(s).toBePending();
            condition = 'failure';
            bus.emit('foo', null);
            await expectAsync(s).toBeRejected();
            expect(spy).withContext('when rejected').toHaveBeenCalledTimes(2);
            // trigger event again
            bus.emit('foo', null);
            await sleep(1);
            expect(spy).withContext('event triggered later').toHaveBeenCalledTimes(2);
          });
        });

        describe('and the scannable is destroyed', () => {
          it('does not invoke the evaluator again', async () => {
            expect(spy).toHaveBeenCalledTimes(1); // eager
            await expectAsync(s).toBePending();
            condition = 'failure';
            bus.emit('foo', null);
            await expectAsync(s).toBeRejected();
            expect(spy).withContext('when rejected').toHaveBeenCalledTimes(2);

            bus.destroy();
            await sleep(1);
            expect(spy).withContext('once destroyed').toHaveBeenCalledTimes(2);
          });
        });

        describe('and the scanner is canceled', () => {
          it('does not invoke the evaluator again', async() => {
            expect(spy).toHaveBeenCalledTimes(1); // eager
            await expectAsync(s).toBePending();
            condition = 'failure';
            bus.emit('foo', null);
            await expectAsync(s).toBeRejected();
            expect(spy).withContext('when rejected').toHaveBeenCalledTimes(2);

            s.cancel();
            await sleep(1);
            expect(spy).withContext('event triggered later').toHaveBeenCalledTimes(2);
          });
        });
      });

      describe('given the Scanner is canceled while still pending', () => {
        describe('and the trigger event is emitted again', () => {
          it('does not invoke the evaluator again', async () => {
            expect(spy).toHaveBeenCalledTimes(1); // eager
            await expectAsync(s).toBePending();
            bus.emit('foo', null);
            await expectAsync(s).toBePending();
            expect(spy).withContext('after event').toHaveBeenCalledTimes(2);

            s.cancel();
            await expectAsync(s).toBeRejected();
            expect(spy).withContext('after cancel').toHaveBeenCalledTimes(2);

            bus.emit('foo', null);
            await sleep(1);
            expect(spy).withContext('event triggered later').toHaveBeenCalledTimes(2);
          });
        });

        describe('and the scannable is destroyed', () => {
          it('does not invoke the evaluator again', async () => {
            expect(spy).toHaveBeenCalledTimes(1); // eager
            await expectAsync(s).toBePending();
            bus.emit('foo', null);
            await expectAsync(s).toBePending();
            expect(spy).withContext('after event').toHaveBeenCalledTimes(2);

            s.cancel();
            await expectAsync(s).toBeRejected();
            expect(spy).withContext('after cancel').toHaveBeenCalledTimes(2);

            bus.destroy();
            await sleep(1);
            expect(spy).withContext('once destroyed').toHaveBeenCalledTimes(2);
          });
        });
      });
    });

    describe('Scanner teardown (pooled)', () => {
      describe('given one of the scanners is canceled', () => {
        let condition: 'success'|'failure';
        let spy: jasmine.Spy;
        let evaluator: (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => void;
        let p1: CancelablePromise<any>;
        let p2: CancelablePromise<any>;

        beforeEach(() => {
          condition = undefined;
          spy = jasmine.createSpy('evaluator');
          evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
            spy();
            if(condition === 'success') {
              resolve(true);
            } else if (condition === 'failure') {
              reject();
            }
          };
          p1 = bus.scan({
            evaluator,
            trigger: 'foo'
          });
          p2 = bus.scan({
            evaluator,
            trigger: 'foo'
          });
        });

        it('does not cancel the other scanner', async() => {
          await expectAsync(p1).toBePending();
          await expectAsync(p2).toBePending();
          expect(spy).toHaveBeenCalledTimes(1); // eager

          p1.cancel();

          await expectAsync(p1).toBeRejected();
          await expectAsync(p2).toBePending();
        });

        describe('given a triggering event is emitted from the Scannable', () => {
          it('still invokes the evaluator', async () => {
            await expectAsync(p1).toBePending();
            await expectAsync(p2).toBePending();
            expect(spy).toHaveBeenCalledTimes(1); // eager

            p1.cancel();

            await expectAsync(p1).toBeRejected();
            await expectAsync(p2).toBePending();

            bus.emit('foo', null);
            await sleep(1);
            expect(spy).toHaveBeenCalledTimes(2);
          });
        });

        describe('given the Scannable is destroyed while the uncanceled scanner is still pending', () => {
          it('still invokes the evaluator', async () => {
            await expectAsync(p1).toBePending();
            await expectAsync(p2).toBePending();
            expect(spy).toHaveBeenCalledTimes(1); // eager

            p1.cancel();

            await expectAsync(p1).toBeRejected();
            await expectAsync(p2).toBePending();

            bus.destroy();
            await sleep(1);
            expect(spy).toHaveBeenCalledTimes(2);
          });
        });

        describe('given the evaluator is resolved', () => {
          it('resolves the uncanceled scanner', async () => {
            await expectAsync(p1).toBePending();
            await expectAsync(p2).toBePending();
            expect(spy).toHaveBeenCalledTimes(1); // eager

            p1.cancel();

            await expectAsync(p1).toBeRejected();
            await expectAsync(p2).toBePending();

            condition = 'success';
            bus.emit('foo', null);
            await expectAsync(p1).toBeRejected();
            await expectAsync(p2).toBeResolved();
            expect(spy).toHaveBeenCalledTimes(2);
          });

          describe('and a triggering event is subsequently emitted from the Scannable', () => {
            it('does not invoke the evaluator again', async () => {
              await expectAsync(p1).toBePending();
              await expectAsync(p2).toBePending();
              expect(spy).toHaveBeenCalledTimes(1); // eager

              p1.cancel();

              await expectAsync(p1).toBeRejected();
              await expectAsync(p2).toBePending();

              condition = 'success';
              bus.emit('foo', null);
              await expectAsync(p1).toBeRejected();
              await expectAsync(p2).toBeResolved();
              expect(spy).toHaveBeenCalledTimes(2);

              bus.emit('foo', null);
              await sleep(1);
              expect(spy).toHaveBeenCalledTimes(2);
            });
          });

          describe('and the Scannable is subsequently destroyed', () => {
            it('does not invoke the evaluator again', async () => {
              await expectAsync(p1).toBePending();
              await expectAsync(p2).toBePending();
              expect(spy).toHaveBeenCalledTimes(1); // eager

              p1.cancel();

              await expectAsync(p1).toBeRejected();
              await expectAsync(p2).toBePending();

              condition = 'success';
              bus.emit('foo', null);
              await expectAsync(p1).toBeRejected();
              await expectAsync(p2).toBeResolved();
              expect(spy).toHaveBeenCalledTimes(2);

              bus.destroy();
              await sleep(1);
              expect(spy).toHaveBeenCalledTimes(2);
            });
          });
        });

        describe('given the evaluator is rejected', () => {
          it('rejects the uncanceled scanner', async () => {
            await expectAsync(p1).toBePending();
            await expectAsync(p2).toBePending();
            expect(spy).toHaveBeenCalledTimes(1); // eager

            p1.cancel();

            await expectAsync(p1).toBeRejected();
            await expectAsync(p2).toBePending();

            condition = 'failure';
            bus.emit('foo', null);
            await expectAsync(p1).toBeRejected();
            await expectAsync(p2).toBeRejected();
            expect(spy).toHaveBeenCalledTimes(2);
          });

          describe('and a triggering event is subsequently emitted from the Scannable', () => {
            it('does not invoke the evaluator again', async () => {
              await expectAsync(p1).toBePending();
              await expectAsync(p2).toBePending();
              expect(spy).toHaveBeenCalledTimes(1); // eager

              p1.cancel();

              await expectAsync(p1).toBeRejected();
              await expectAsync(p2).toBePending();

              condition = 'failure';
              bus.emit('foo', null);
              await expectAsync(p1).toBeRejected();
              await expectAsync(p2).toBeRejected();
              expect(spy).toHaveBeenCalledTimes(2);

              bus.emit('foo', null);
              await sleep(1);
              expect(spy).toHaveBeenCalledTimes(2);
            });
          });

          describe('and the Scannable is subsequently destroyed', () => {
            it('does not invoke the evaluator again', async () => {
              await expectAsync(p1).toBePending();
              await expectAsync(p2).toBePending();
              expect(spy).toHaveBeenCalledTimes(1); // eager

              p1.cancel();

              await expectAsync(p1).toBeRejected();
              await expectAsync(p2).toBePending();

              condition = 'failure';
              bus.emit('foo', null);
              await expectAsync(p1).toBeRejected();
              await expectAsync(p2).toBeRejected();
              expect(spy).toHaveBeenCalledTimes(2);

              bus.destroy();
              await sleep(1);
              expect(spy).toHaveBeenCalledTimes(2);
            });
          });
        });
      });
    });

    describe('given params.timeout is configured', () => {
      describe('and its value is 0', () => {
        describe('given pooling is configured', () => {
          it('pooling is used (timeout is ignored)', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: 'foo',
              timeout: 0
            });
            const p2 = bus.scan({
              evaluator,
              trigger: 'foo'
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeTrue();
          });
        });
      });

      describe('and its value is < 0', () => {
        describe('given pooling is configured', () => {
          it('pooling is used (timeout is ignored)', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: 'foo',
              timeout: -1
            });
            const p2 = bus.scan({
              evaluator,
              trigger: 'foo'
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeTrue();
          });
        });
      });

      describe('and its value is > 0', () => {
        it('the scan is canceled after `params.timeout` ms', (done) => {
          const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
            // doing nothing in the evaluator
            return;
          };

          const p1 = bus.scan({
            evaluator,
            trigger: 'foo',
            timeout: 100
          });
          expect(bus.getListenerCountFor('foo')).toBeGreaterThan(0);

          p1.then(() => done.fail())
          .catch((e) => {
            expect(e).toBeInstanceOf(TimeoutExpiredError);
            expect(bus.getListenerCountFor('foo')).toBe(0);
            done();
          });
        });

        describe('given pooling is configured', () => {
          it('it does not pool the scanners', () => {
            const evaluator = (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => {
              // doing nothing in the evaluator
              return;
            };

            const p1 = bus.scan({
              evaluator,
              trigger: 'foo',
              timeout: 100
            });
            const p2 = bus.scan({
              evaluator,
              trigger: 'foo',
              timeout: 100
            });

            expect((p1 as any)[INTERNAL_PROMISE] === (p2 as any)[INTERNAL_PROMISE]).toBeFalse();

            p1.catch((e: unknown): void => null);
            p2.catch((e: unknown): void => null);

            p1.cancel();
            p2.cancel();
          });
        });

        describe('interop with eager evaluation', () => {
          let setTimeoutSpy: jasmine.Spy;
          beforeEach(() => {
            setTimeoutSpy = spyOn(globalThis, 'setTimeout').and.callThrough();
          });

          describe('given the evaluator resolves during eager evaluation', () => {
            it('does not schedule a timer', async () => {
              const p = bus.scan(
                'foo',
                (resolve: Scanner.Resolver<boolean>) => resolve(true),
                {timeout: 100}
              );

              expect(setTimeoutSpy).not.toHaveBeenCalled();
              expect(bus.getListenerCountFor('foo')).toBe(0);
              await expectAsync(p).toBeResolvedTo(true);
            });
          });

          describe('given the evaluator rejects during eager evaluation', () => {
            it('does not schedule a timer', async () => {
              const err = new Error('nope');
              const p = bus.scan(
                'foo',
                (resolve: Scanner.Resolver<boolean>, reject: Scanner.Rejecter) => reject(err),
                {timeout: 100}
              );

              expect(setTimeoutSpy).not.toHaveBeenCalled();
              expect(bus.getListenerCountFor('foo')).toBe(0);
              await expectAsync(p).toBeRejectedWith(err);
            });
          });

          describe('given the evaluator does not settle during eager evaluation', () => {
            it('schedules a timer', () => {
              const p = bus.scan(
                'foo',
                (resolve: Scanner.Resolver<boolean>) => undefined,
                {timeout: 100}
              );

              expect(setTimeoutSpy).toHaveBeenCalled();
              expect(bus.getListenerCountFor('foo')).toBe(1);
              p.catch((e: unknown): void => null);
              p.cancel();
            });
          });
        });
      });
    });
  });
});

function combinedListenersToMap(bus: Strongbus.Bus<TestEventMap>): Map<string | number | symbol, Set<unknown>> {
  const map = new Map<string | number | symbol, Set<unknown>>();
  bus.forEach((event, handlers) => {
    map.set(event, new Set(handlers));
  });
  return map;
}

function ownListenersToMap(bus: Strongbus.Bus<TestEventMap>): Map<string | number | symbol, Set<unknown>> {
  const map = new Map<string | number | symbol, Set<unknown>>();
  bus.forEach((event, handlers) => {
    map.set(event, new Set(handlers));
  }, {scope: Strongbus.ListenerScope.OWN});
  return map;
}

function combinedListenerEvents(bus: Strongbus.Bus<TestEventMap>): string[] {
  const keys: string[] = [];
  bus.forEach((event) => keys.push(String(event)));
  return keys;
}