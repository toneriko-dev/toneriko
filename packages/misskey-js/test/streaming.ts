import { describe, test, expect, vi } from 'vitest';
import WS from 'vitest-websocket-mock';
import { MAX_OFFLINE_MESSAGE_BYTES, MAX_OFFLINE_MESSAGE_COUNT } from '../src/reconnecting-ws.js';
import Stream from '../src/streaming.js';

describe('Streaming', () => {
	test('useChannel with parameters', async () => {
		const server = new WS('wss://misskey.test/streaming');
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const chatChannelReceived: any[] = [];
		const chat = stream.useChannel('chat', { other: 'aaa' });
		chat.on('message', (payload) => {
			chatChannelReceived.push(payload);
		});

		const ws = await server.connected;
		expect(new URLSearchParams(new URL(ws.url).search).get('i')).toBe('TOKEN');

		const msg = JSON.parse((await server.nextMessage) as string);
		const chatChannelId = msg.body.id;
		expect(msg.type).toBe('connect');
		expect(msg.body.channel).toBe('chat');
		expect(msg.body.params).toEqual({ other: 'aaa' });
		expect(chatChannelId != null).toBe(true);

		server.send(
			JSON.stringify({
				type: 'channel',
				body: {
					id: chatChannelId,
					type: 'message',
					body: {
						id: 'foo',
					},
				},
			}),
		);

		expect(chatChannelReceived[0]).toEqual({
			id: 'foo',
		});

		stream.close();
		server.close();
	});

	test('ちゃんとチャンネルごとにidが異なる', async () => {
		const server = new WS('wss://misskey.test/streaming');
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });

		stream.useChannel('chat', { other: 'aaa' });
		stream.useChannel('chat', { other: 'bbb' });

		const ws = await server.connected;
		expect(new URLSearchParams(new URL(ws.url).search).get('i')).toBe('TOKEN');

		const msg = JSON.parse((await server.nextMessage) as string);
		const chatChannelId = msg.body.id;
		const msg2 = JSON.parse((await server.nextMessage) as string);
		const chatChannelId2 = msg2.body.id;

		expect(chatChannelId != null).toBe(true);
		expect(chatChannelId2 != null).toBe(true);
		expect(chatChannelId).not.toEqual(chatChannelId2);

		stream.close();
		server.close();
	});

	test('Connection#dispose', async () => {
		const server = new WS('wss://misskey.test/streaming');
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const mainChannelReceived: any[] = [];
		const main = stream.useChannel('main');
		main.on('meUpdated', (payload) => {
			mainChannelReceived.push(payload);
		});

		const ws = await server.connected;
		expect(new URLSearchParams(new URL(ws.url).search).get('i')).toBe('TOKEN');

		const msg = JSON.parse((await server.nextMessage) as string);
		const mainChannelId = msg.body.id;
		expect(msg.type).toBe('connect');
		expect(msg.body.channel).toBe('main');
		expect(mainChannelId != null).toBe(true);
		main.dispose();

		server.send(
			JSON.stringify({
				type: 'channel',
				body: {
					id: mainChannelId,
					type: 'meUpdated',
					body: {
						id: 'foo',
					},
				},
			}),
		);

		expect(mainChannelReceived).toHaveLength(0);

		stream.close();
		server.close();
	});

	test('サーバー切断後に自動再接続し、共有チャンネルを再購読する', async () => {
		let server = new WS('wss://misskey.test/streaming');
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const connected: unknown[] = [];
		stream.on('_connected_', () => connected.push(true));
		stream.useChannel('main');

		await server.connected;
		const first = JSON.parse((await server.nextMessage) as string);
		expect(first.type).toBe('connect');
		expect(first.body.channel).toBe('main');

		server.close();
		server = new WS('wss://misskey.test/streaming');

		await server.connected;
		const resub = JSON.parse((await server.nextMessage) as string);
		expect(resub.type).toBe('connect');
		expect(resub.body.channel).toBe('main');
		expect(resub.body.id).toEqual(first.body.id);
		expect(connected).toHaveLength(2);

		stream.close();
		server.close();
	});

	test('再接続時は再購読をキュー済みチャンネルメッセージより先に送る', async () => {
		let server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const chat = stream.useChannel('chat', { other: 'aaa' });
		chat.send('read', { id: 'aaa' });
		let connectedCount = 0;
		stream.on('_connected_', () => {
			connectedCount++;
			if (connectedCount === 2) {
				chat.send('read', { id: 'from-connected-listener' });
			}
		});

		try {
			const ws = await server.connected;
			expect(new URLSearchParams(new URL(ws.url).search).get('i')).toBe('TOKEN');
			const initialConnect = (await server.nextMessage) as { type: string; body: { id: string; params: unknown } };
			expect(initialConnect).toMatchObject({
				type: 'connect',
				body: { id: chat.id, channel: 'chat' },
			});
			expect(initialConnect.body.params).toEqual({ other: 'aaa' });
			expect(await server.nextMessage).toEqual({
				type: 'ch',
				body: { id: initialConnect.body.id, type: 'read', body: { id: 'aaa' } },
			});
			server.close();

			stream.send('generic', { order: 1 });
			chat.send('read', { id: 'queued' });
			stream.send('generic', { order: 2 });

			server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
			await server.connected;

			expect(await server.nextMessage).toEqual(initialConnect);
			expect(await server.nextMessage).toEqual({ type: 'generic', body: { order: 1 } });
			expect(await server.nextMessage).toEqual({
				type: 'ch',
				body: { id: initialConnect.body.id, type: 'read', body: { id: 'queued' } },
			});
			expect(await server.nextMessage).toEqual({ type: 'generic', body: { order: 2 } });
			expect(await server.nextMessage).toEqual({
				type: 'ch',
				body: { id: initialConnect.body.id, type: 'read', body: { id: 'from-connected-listener' } },
			});

			server.close();
			expect(() => stream.heartbeat()).not.toThrow();
		} finally {
			stream.close();
			server.close();
		}
	});

	test('通常キューの件数上限を超えても複数チャンネルの再購読を破棄しない', async () => {
		let server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const channels = [
			stream.useChannel('chat', { other: 'aaa' }),
			stream.useChannel('chat', { other: 'bbb' }),
			stream.useChannel('chat', { other: 'ccc' }),
		];

		try {
			await server.connected;
			const initialConnects = [];
			while (initialConnects.length < channels.length) {
				initialConnects.push(await server.nextMessage);
			}
			server.close();

			for (let i = 0; i <= MAX_OFFLINE_MESSAGE_COUNT; i++) {
				stream.send('generic', { index: i });
			}

			server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
			await server.connected;
			for (const connect of initialConnects) {
				expect(await server.nextMessage).toEqual(connect);
			}

			for (let i = 1; i <= MAX_OFFLINE_MESSAGE_COUNT; i++) {
				expect(await server.nextMessage).toEqual({ type: 'generic', body: { index: i } });
			}
		} finally {
			stream.close();
			server.close();
		}
	});

	test('通常キューのバイト上限を超えても複数チャンネルの再購読を破棄しない', async () => {
		let server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const channels = [stream.useChannel('chat', { other: 'aaa' }), stream.useChannel('chat', { other: 'bbb' })];
		const data = 'a'.repeat(MAX_OFFLINE_MESSAGE_BYTES / 2);

		try {
			await server.connected;
			const initialConnects = [];
			while (initialConnects.length < channels.length) {
				initialConnects.push(await server.nextMessage);
			}
			server.close();

			stream.send('generic', { marker: 'old' });
			stream.send('generic', { marker: 'first', data });
			stream.send('generic', { marker: 'second', data });

			server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
			await server.connected;
			for (const connect of initialConnects) {
				expect(await server.nextMessage).toEqual(connect);
			}
			expect(await server.nextMessage).toEqual({ type: 'generic', body: { marker: 'second', data } });
		} finally {
			stream.close();
			server.close();
		}
	});

	test('不正な受信メッセージを_error_として通知する', async () => {
		const server = new WS('wss://misskey.test/streaming');
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const errors: Error[] = [];
		stream.on('_error_', (error) => errors.push(error));

		try {
			await server.connected;
			server.send('{');
			server.send(JSON.stringify([]));
			server.send(JSON.stringify({ type: 'channel', body: { id: 1, type: 'event' } }));

			expect(errors.map((error) => error.message)).toEqual([
				'Failed to parse streaming message as JSON',
				'Invalid streaming message envelope',
				'Invalid streaming channel message',
			]);
		} finally {
			stream.close();
			server.close();
		}
	});

	test('予約済みローカルイベント名をwireから配送しない', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const errors: Error[] = [];
		let connected = 0;
		stream.on('_error_', (error) => errors.push(error));
		stream.on('_connected_', () => connected++);

		try {
			await server.connected;
			expect(connected).toBe(1);

			server.send({ type: '_error_', body: 'not an Error' });
			server.send({ type: '_connected_', body: null });

			expect(connected).toBe(1);
			expect(errors).toHaveLength(2);
			expect(errors.every((error) => error instanceof Error)).toBe(true);
		} finally {
			stream.close();
			server.close();
		}
	});

	test('未知のトップレベルイベントは互換性のため配送する', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const received: unknown[] = [];
		const on = stream.on as unknown as (event: string, listener: (payload: unknown) => void) => Stream;
		on.call(stream, 'futureEvent', (payload) => received.push(payload));

		try {
			await server.connected;
			server.send({ type: 'futureEvent', body: { value: 1 } });

			expect(received).toEqual([{ value: 1 }]);
		} finally {
			stream.close();
			server.close();
		}
	});

	test('未知のconnected IDを接続済みとして記録しない', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		stream.useChannel('main');

		try {
			await server.connected;
			await server.nextMessage;
			server.send({ type: 'connected', body: { id: '2' } });

			const chat = stream.useChannel('chat', { other: 'aaa' });
			const connect = (await server.nextMessage) as { type: string; body: { id: string } };
			let ready = false;
			void chat.ready.then(() => {
				ready = true;
			});
			await Promise.resolve();

			expect(connect.body.id).toBe('2');
			expect(ready).toBe(false);

			server.send({ type: 'connected', body: { id: '2' } });
			await chat.ready;
			expect(ready).toBe(true);
		} finally {
			stream.close();
			server.close();
		}
	});

	test('最後の共有接続をdisposeして3秒経つとdisconnectする', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const main = stream.useChannel('main');

		try {
			await server.connected;
			const connect = (await server.nextMessage) as { type: string; body: { id: string; channel: string } };
			expect(connect.type).toBe('connect');

			vi.useFakeTimers();
			main.dispose();
			await vi.advanceTimersByTimeAsync(2999);
			expect(server).toHaveReceivedMessages([connect]);

			await vi.advanceTimersByTimeAsync(1);
			await vi.advanceTimersByTimeAsync(10);
			expect(server).toHaveReceivedMessages([connect, { type: 'disconnect', body: { id: connect.body.id } }]);
		} finally {
			vi.useRealTimers();
			stream.close();
			server.close();
		}
	});

	test('同じチャンネルの共有接続を使い回す', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const receivedByFirst: unknown[] = [];
		const receivedBySecond: unknown[] = [];
		const first = stream.useChannel('main');
		const second = stream.useChannel('main');
		first.on('meUpdated', (payload) => receivedByFirst.push(payload));
		second.on('meUpdated', (payload) => receivedBySecond.push(payload));

		try {
			const ws = await server.connected;
			expect(new URLSearchParams(new URL(ws.url).search).get('i')).toBe('TOKEN');
			const connect = (await server.nextMessage) as { type: string; body: { id: string; channel: string } };
			expect(connect.type).toBe('connect');
			expect(connect.body.channel).toBe('main');
			expect(connect.body.id != null).toBe(true);
			expect(first.id).toBe(connect.body.id);
			expect(second.id).toBe(connect.body.id);
			expect(server).toHaveReceivedMessages([connect]);

			const payload = { id: 'foo' };
			server.send({
				type: 'channel',
				body: {
					id: connect.body.id,
					type: 'meUpdated',
					body: payload,
				},
			});
			expect(receivedByFirst).toEqual([payload]);
			expect(receivedBySecond).toEqual([payload]);
		} finally {
			first.dispose();
			second.dispose();
			stream.close();
			server.close();
		}
	});

	test('共有接続のdisposeは冪等で、再利用後も正常に切断する', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const first = stream.useChannel('main');
		let reused: ReturnType<typeof stream.useChannel> | undefined;

		try {
			await server.connected;
			const connect = (await server.nextMessage) as { type: string; body: { id: string; channel: string } };
			vi.useFakeTimers();

			first.dispose();
			first.dispose();
			await vi.advanceTimersByTimeAsync(2999);

			reused = stream.useChannel('main');
			expect(reused.id).toBe(connect.body.id);
			await vi.advanceTimersByTimeAsync(20);
			expect(server).toHaveReceivedMessages([connect]);

			reused.dispose();
			await vi.advanceTimersByTimeAsync(3010);
			expect(server).toHaveReceivedMessages([connect, { type: 'disconnect', body: { id: connect.body.id } }]);
		} finally {
			vi.useRealTimers();
			reused?.dispose();
			stream.close();
			server.close();
		}
	});

	test('配信中に共有接続を解除しても、残りの受け手へ同じイベントを1回ずつ配送する', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const received: string[] = [];
		const first = stream.useChannel('main');
		const second = stream.useChannel('main');
		const third = stream.useChannel('main');
		first.on('meUpdated', () => {
			received.push('first');
			first.dispose();
			first.dispose();
		});
		second.on('meUpdated', () => received.push('second'));
		third.on('meUpdated', () => received.push('third'));

		try {
			await server.connected;
			const connect = (await server.nextMessage) as { body: { id: string } };
			const event = { type: 'channel', body: { id: connect.body.id, type: 'meUpdated', body: { id: 'foo' } } };

			server.send(event);
			expect(received).toEqual(['first', 'second', 'third']);

			server.send(event);
			expect(received).toEqual(['first', 'second', 'third', 'second', 'third']);
		} finally {
			second.dispose();
			third.dispose();
			stream.close();
			server.close();
		}
	});

	test('配信中に別の共有接続を解除すると、解除した受け手だけに届かない', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const received: string[] = [];
		const first = stream.useChannel('main');
		const second = stream.useChannel('main');
		const third = stream.useChannel('main');
		first.on('meUpdated', () => {
			received.push('first');
			second.dispose();
		});
		second.on('meUpdated', () => received.push('second'));
		third.on('meUpdated', () => received.push('third'));

		try {
			await server.connected;
			const connect = (await server.nextMessage) as { body: { id: string } };
			server.send({ type: 'channel', body: { id: connect.body.id, type: 'meUpdated', body: { id: 'foo' } } });
			expect(received).toEqual(['first', 'third']);
		} finally {
			first.dispose();
			third.dispose();
			stream.close();
			server.close();
		}
	});

	test('接続完了の通知中に共有接続を解除しても、残りの受け手へ通知する', async () => {
		const server = new WS('wss://misskey.test/streaming', { jsonProtocol: true });
		const stream = new Stream('https://misskey.test', { token: 'TOKEN' });
		const notified: string[] = [];
		const first = stream.useChannel('main');
		const second = stream.useChannel('main');
		const onConnected = () => {
			notified.push('stream:first');
			stream.off('_connected_', onConnected);
			first.dispose();
		};
		stream.on('_connected_', onConnected);
		stream.on('_connected_', () => notified.push('stream:second'));

		try {
			await server.connected;
			const connect = (await server.nextMessage) as { body: { id: string } };
			await vi.waitFor(() => expect(notified).toEqual(['stream:first', 'stream:second']));

			const third = stream.useChannel('main');
			void second.ready.then(() => {
				notified.push('ready:second');
				second.dispose();
			});
			void third.ready.then(() => notified.push('ready:third'));
			server.send({ type: 'connected', body: { id: connect.body.id } });
			await third.ready;
			expect(notified).toEqual(['stream:first', 'stream:second', 'ready:second', 'ready:third']);
			third.dispose();
		} finally {
			stream.close();
			server.close();
		}
	});
});
