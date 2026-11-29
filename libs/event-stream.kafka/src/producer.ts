import {EventStreamEmitter, SchemaName, TopicEvent} from "@threeplay/event-stream";
import {CachedSchemaRegistry, Schema, SchemaRegistry} from "@threeplay/schema";
import {Kafka, KafkaJSConnectionError, Producer} from "kafkajs";
import {Lists, Objects} from "@threeplay/collections";
import {Promises} from "@threeplay/promises";
import {Callback} from "./utils";

enum KafkaConnectionState {
    Disconnected = 'disconnected',
    Connecting = 'connecting',
    Ready = 'ready',
    Sending = 'sending',
    Disconnecting = 'disconnecting',
}

export interface KafkaEventStreamEmitterOptions {
    /**
     * Interval for the background flush that drains anything still queued (after a failed send,
     * or events queued while a send was in flight). 0 disables it. Default: 1000ms.
     */
    autoFlushIntervalMs?: number;
    /** Max events per `sendBatch` call. The queue is drained in batches of this size. Default: 100. */
    maxBatchSize?: number;
}

const DEFAULT_AUTO_FLUSH_INTERVAL_MS = 1000;
const DEFAULT_MAX_BATCH_SIZE = 100;
const RECONNECT_DELAY_MS = 5000;

export class KafkaEventStreamEmitter implements EventStreamEmitter {
    private isEnabled = false;
    private state: KafkaConnectionState = KafkaConnectionState.Disconnected;
    private queue: TopicEvent[] = [];
    private batch: TopicEvent[] = [];
    private callback = new Callback();
    private registry: CachedSchemaRegistry;
    private connecting?: Promise<void>;
    private draining?: Promise<void>;
    private autoFlushTimer?: NodeJS.Timeout;
    private readonly autoFlushIntervalMs: number;
    private readonly maxBatchSize: number;

    public static withConfig(config: {
        clientId: string;
        brokers: string[],
        schemaRegistry: SchemaRegistry,
    } & KafkaEventStreamEmitterOptions): KafkaEventStreamEmitter {
        return this.withClient(new Kafka({
            clientId: config.clientId,
            brokers: config.brokers,
        }), config.schemaRegistry, config);
    }

    public static withClient(
        client: Kafka,
        schemaRegistry: SchemaRegistry,
        options: KafkaEventStreamEmitterOptions = {},
    ): KafkaEventStreamEmitter {
        return new KafkaEventStreamEmitter(client.producer(), schemaRegistry, options);
    }

    private constructor(
        private readonly producer: Producer,
        schemaRegistry: SchemaRegistry,
        options: KafkaEventStreamEmitterOptions,
    ) {
        this.registry = CachedSchemaRegistry.wrapIfNeeded(schemaRegistry);
        this.autoFlushIntervalMs = options.autoFlushIntervalMs ?? DEFAULT_AUTO_FLUSH_INTERVAL_MS;
        this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
        this.enable({ resetBuffer: true }).catch();
    }

    /** Events accepted by `emit` that have not been sent to Kafka yet. */
    public get pending(): number {
        return this.queue.length + this.batch.length;
    }

    public async enable(options: { resetBuffer?: boolean }): Promise<void> {
        if (!this.isEnabled) {
            this.isEnabled = true;
            if (options.resetBuffer) {
                this.queue = [];
                this.batch = [];
            }
            this.startAutoFlush();
            this.callback.once(1000, async () => this.drainInBackground());
        }
    }

    public async disable(options: { flush?: boolean } = {}): Promise<void> {
        if (this.isEnabled) {
            if (options.flush) {
                await this.flush().catch(e => console.log(`Error flushing on disable`, e));
            }
            this.isEnabled = false;
            this.stopAutoFlush();
            this.callback.cancel();
            await this.disconnect();
        }
    }

    /**
     * Queues the event and returns without waiting for Kafka. Use `flush()` to wait for delivery.
     */
    public async emit(event: TopicEvent): Promise<void> {
        this.queue.push(event);
        if (this.isEnabled) {
            this.drainInBackground();
        }
    }

    /**
     * Sends everything queued so far. Resolves once the queue is empty, rejects if a send fails
     * (the failed batch stays queued and is retried by the next flush).
     */
    public async flush(): Promise<void> {
        while (this.pending > 0) {
            await this.drain();
        }
    }

    private startAutoFlush(): void {
        if (this.autoFlushIntervalMs > 0 && !this.autoFlushTimer) {
            this.autoFlushTimer = setInterval(() => {
                if (this.pending > 0) {
                    this.drainInBackground();
                }
            }, this.autoFlushIntervalMs);
            this.autoFlushTimer.unref?.();
        }
    }

    private stopAutoFlush(): void {
        if (this.autoFlushTimer) {
            clearInterval(this.autoFlushTimer);
            this.autoFlushTimer = undefined;
        }
    }

    private drainInBackground(): void {
        this.drain().catch(e => console.log(`Error during flush`, e));
    }

    /** Single in-flight drain: concurrent callers share it. */
    private drain(): Promise<void> {
        if (!this.draining) {
            this.draining = this.drainQueue().finally(() => {
                this.draining = undefined;
            });
        }
        return this.draining;
    }

    private async drainQueue(): Promise<void> {
        if (this.pending === 0) {
            return;
        }
        if (this.state !== KafkaConnectionState.Ready) {
            await this.connect();
        }
        if (this.state !== KafkaConnectionState.Ready) {
            throw Error(`Kafka producer not connected (${this.state}), ${this.pending} events pending`);
        }
        while (this.pending > 0) {
            try {
                await this.sendNextBatch();
            } catch (e) {
                if (e instanceof KafkaJSConnectionError) {
                    await this.disconnect();
                } else {
                    this.state = KafkaConnectionState.Ready;
                }
                throw e;
            }
        }
    }

    private connect(): Promise<void> {
        if (!this.connecting) {
            this.connecting = this.doConnect().finally(() => {
                this.connecting = undefined;
            });
        }
        return this.connecting;
    }

    private async doConnect(): Promise<void> {
        if (this.state === KafkaConnectionState.Ready || this.state === KafkaConnectionState.Sending) {
            return;
        }
        this.callback.cancel();
        this.state = KafkaConnectionState.Connecting;
        try {
            await this.producer.connect();
            this.state = KafkaConnectionState.Ready;
        } catch (e) {
            console.log(`Failed connecting Kafka producer`, e);
            this.state = KafkaConnectionState.Disconnected;
            this.callback.once(RECONNECT_DELAY_MS, async () => {
                if (this.isEnabled) {
                    this.drainInBackground();
                }
            });
        }
    }

    private async sendNextBatch(): Promise<void> {
        this.state = KafkaConnectionState.Sending;
        if (this.batch.length === 0) {
            this.batch = this.queue.splice(0, this.maxBatchSize);
        }

        await this.registry.cacheIfNeeded(
            this.batch
                .map(item => item.schema as string)
                .filter(schema => typeof schema === 'string')
        );
        const byTopic = Lists.groupBy(this.batch, 'topic');

        await this.producer.sendBatch({
            topicMessages: await Promises.map([...byTopic.entries()], async ([topic, events]) => ({
                topic,
                messages: await Promises.map(events, async event => Objects.removeUndefined({
                    key: event.metadata?.key,
                    headers: {
                        schema: schemaName(event.schema),
                        correlationId: event.metadata?.correlationId,
                    },
                    value: await this.serialize(event),
                })),
            }))
        });

        this.batch = [];
        this.state = KafkaConnectionState.Ready;
    }

    private async disconnect(): Promise<void> {
        this.state = KafkaConnectionState.Disconnecting;
        await this.producer.disconnect().catch(() => undefined);
        this.state = KafkaConnectionState.Disconnected;
    }

    private async serialize(event: TopicEvent): Promise<Buffer> {
        if (!event.schema) {
            if (Buffer.isBuffer(event.data)) {
                return event.data;
            } else if (typeof event.data === 'string') {
                return Buffer.from(event.data, 'utf-8');
            }
            return Buffer.from(JSON.stringify(event.data), 'utf-8');
        } else if (typeof event.schema === 'string') {
            const schema = await this.registry.getSchema(event.schema);
            if (schema) {
                return schema.serialize(event.data);
            }
            throw Error(`Missing schema '${event.schema}' while serializing topic event`);
        }
        return (event.schema as Schema<unknown>).serialize(event.data);
    }
}

function schemaName(schema: SchemaName | Schema<unknown> | undefined): string | undefined {
    if (typeof schema === 'string') {
        return schema;
    }
    return (schema as Schema<unknown>)?.name;
}
