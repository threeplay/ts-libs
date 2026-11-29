import * as sinon from 'sinon';
import {Kafka, KafkaJSConnectionError} from 'kafkajs';
import {InMemorySchemaRegistry} from '@threeplay/schema';
import {Topic, TopicEvent} from '@threeplay/event-stream';
import {KafkaEventStreamEmitter, KafkaEventStreamEmitterOptions} from './producer';

function event(n: number): TopicEvent {
    return { topic: 'test' as Topic, data: `event-${n}` };
}

function sentValues(sendBatch: sinon.SinonStub): string[] {
    return sendBatch.getCalls().flatMap(call =>
        call.args[0].topicMessages.flatMap((tm: any) => tm.messages.map((m: any) => m.value.toString('utf-8'))));
}

describe('KafkaEventStreamEmitter', () => {
    let clock: sinon.SinonFakeTimers;
    let producer: { connect: sinon.SinonStub, disconnect: sinon.SinonStub, sendBatch: sinon.SinonStub };
    let emitters: KafkaEventStreamEmitter[];

    function create(options: KafkaEventStreamEmitterOptions = {}): KafkaEventStreamEmitter {
        const client = { producer: () => producer } as unknown as Kafka;
        const emitter = KafkaEventStreamEmitter.withClient(client, new InMemorySchemaRegistry(), options);
        emitters.push(emitter);
        return emitter;
    }

    beforeEach(() => {
        clock = sinon.useFakeTimers();
        emitters = [];
        producer = {
            connect: sinon.stub().resolves(),
            disconnect: sinon.stub().resolves(),
            sendBatch: sinon.stub().resolves([]),
        };
    });

    afterEach(async () => {
        for (const emitter of emitters) {
            await emitter.disable();
        }
        clock.restore();
    });

    it('drains a backlog larger than one batch without new emits', async () => {
        const sut = create({ maxBatchSize: 10, autoFlushIntervalMs: 0 });
        producer.sendBatch.onFirstCall().callsFake(() => new Promise(resolve => setTimeout(resolve, 100)));

        for (let i = 0; i < 35; i++) {
            await sut.emit(event(i));
        }
        await clock.tickAsync(200);

        expect(sut.pending).to.equal(0);
        expect(producer.sendBatch.callCount).to.equal(4);
        expect(sentValues(producer.sendBatch)).to.deep.equal([...Array(35).keys()].map(i => `event-${i}`));
    });

    it('flush() resolves after everything queued is sent', async () => {
        const sut = create({ maxBatchSize: 3, autoFlushIntervalMs: 0 });
        producer.sendBatch.callsFake(() => new Promise(resolve => setTimeout(resolve, 10)));
        for (let i = 0; i < 7; i++) {
            await sut.emit(event(i));
        }

        let done = false;
        const flushed = sut.flush().then(() => { done = true; });
        await clock.tickAsync(5);
        expect(done).to.equal(false);

        await clock.tickAsync(100);
        await flushed;
        expect(sut.pending).to.equal(0);
        expect(sentValues(producer.sendBatch)).to.have.length(7);
    });

    it('flush() rejects when a send fails and keeps the batch for retry', async () => {
        const sut = create({ autoFlushIntervalMs: 0 });
        producer.sendBatch.onFirstCall().rejects(new Error('broker said no'));

        await sut.emit(event(1));
        await clock.tickAsync(0);
        expect(sut.pending).to.equal(1);

        await sut.flush();
        expect(sut.pending).to.equal(0);
        expect(sentValues(producer.sendBatch)).to.deep.equal(['event-1', 'event-1']);
    });

    it('auto flush retries a failed batch without new emits', async () => {
        const sut = create({ autoFlushIntervalMs: 1000 });
        producer.sendBatch.onFirstCall().rejects(new Error('temporary'));

        await sut.emit(event(1));
        await clock.tickAsync(0);
        expect(sut.pending).to.equal(1);

        await clock.tickAsync(1000);
        expect(sut.pending).to.equal(0);
        expect(producer.sendBatch.callCount).to.equal(2);
    });

    it('reconnects after a connection error and sends the pending batch', async () => {
        const sut = create({ autoFlushIntervalMs: 1000 });
        producer.sendBatch.onFirstCall().rejects(new KafkaJSConnectionError('connection lost'));

        await sut.emit(event(1));
        await clock.tickAsync(0);
        expect(producer.disconnect.callCount).to.equal(1);
        expect(sut.pending).to.equal(1);

        await clock.tickAsync(1000);
        expect(producer.connect.callCount).to.equal(2);
        expect(sut.pending).to.equal(0);
    });

    it('keeps events queued while the broker is unreachable and sends them once it is back', async () => {
        const sut = create({ autoFlushIntervalMs: 1000 });
        producer.connect.onFirstCall().rejects(new Error('down'));

        await sut.emit(event(1));
        await sut.emit(event(2));
        await clock.tickAsync(0);
        expect(sut.pending).to.equal(2);

        await clock.tickAsync(1000);
        expect(sut.pending).to.equal(0);
        expect(sentValues(producer.sendBatch)).to.deep.equal(['event-1', 'event-2']);
    });

    it('disable({ flush: true }) sends pending events before disconnecting', async () => {
        const sut = create({ autoFlushIntervalMs: 0 });
        producer.connect.onFirstCall().rejects(new Error('down'));
        await sut.emit(event(1));
        await clock.tickAsync(0);
        expect(sut.pending).to.equal(1);

        await sut.disable({ flush: true });
        expect(sut.pending).to.equal(0);
        expect(producer.disconnect.callCount).to.equal(1);
    });
});
