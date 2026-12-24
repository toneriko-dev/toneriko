/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { registrationTicket } from '@/db/schema/registration-ticket.js';
import { userPending } from '@/db/schema/user-pending.js';
import { userProfile } from '@/db/schema/user-profile.js';
import { fetchLocalUserByUsernameFromDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { handleApiSigninFlow } from '@/server/rest/auth/signin.js';
import { signupPendingWithApi, signupWithApi } from '@/server/rest/auth/signup.js';

type Mail = { to: string; body: string };

/** 受け取った内容を残すだけの SMTP サーバー。 */
function createMailServer() {
	const mails: Mail[] = [];
	const state = { rejects: false };
	const server: Server = createServer((socket: Socket) => {
		let to = '';
		let data: string[] | null = null;
		let rest = '';
		socket.on('error', () => {});
		socket.write('220 test\r\n');
		socket.on('data', (chunk) => {
			const lines = (rest + chunk.toString()).split('\r\n');
			rest = lines.pop()!;
			for (const line of lines) {
				if (data != null) {
					if (line !== '.') {
						data.push(line);
						continue;
					}
					// quoted-printable の行の継続と、エスケープした = を戻す。
					mails.push({ to, body: data.join('\n').replaceAll('=\n', '').replaceAll('=3D', '=') });
					data = null;
					socket.write('250 ok\r\n');
				} else if (/^RCPT TO:/i.test(line)) {
					to = /<(.+?)>/.exec(line)![1]!;
					socket.write(state.rejects ? '550 rejected\r\n' : '250 ok\r\n');
				} else if (/^DATA/i.test(line)) {
					data = [];
					socket.write('354 go\r\n');
				} else if (/^QUIT/i.test(line)) {
					socket.end('221 bye\r\n');
				} else {
					socket.write('250 ok\r\n');
				}
			}
		});
	});
	return { server, mails, state };
}

describe('登録の流れ', () => {
	const PASSWORD = 'password';
	const mail = createMailServer();
	let runtime: RuntimeDependencies;
	let deps: Parameters<typeof signupPendingWithApi>[0];
	let serial = 0;
	let ip = '';

	beforeAll(async () => {
		await new Promise<void>((resolve) => mail.server.listen(0, '127.0.0.1', resolve));
		runtime = await createRuntimeDependencies(loadConfig());
		deps = { ...runtime, logger: runtime.loggerService.getLogger('test-signup') };
	});

	afterAll(async () => {
		await runtime.dispose();
		await new Promise<void>((resolve) => mail.server.close(() => resolve()));
	});

	beforeEach(() => {
		// 招待コードの確認と回数制限は、テスト環境では働かない。
		vi.stubEnv('NODE_ENV', 'production');
		ip = `192.0.2.${++serial}`;
		mail.mails.length = 0;
		mail.state.rejects = false;
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	const unique = () => genId().replaceAll('-', '').slice(-18);

	function configure(options: { invitation?: boolean; email?: boolean; enableEmail?: boolean }) {
		Object.assign(runtime.meta, {
			disableRegistration: options.invitation ?? false,
			emailRequiredForSignup: options.email ?? false,
			enableEmail: options.enableEmail ?? true,
			enableActiveEmailValidation: false,
			email: 'admin@example.test',
			smtpHost: '127.0.0.1',
			smtpPort: (mail.server.address() as AddressInfo).port,
			smtpSecure: false,
			smtpUser: null,
			smtpPass: null,
		});
	}

	async function createInvitation(expiresAt: Date | null = null): Promise<string> {
		const code = unique();
		await runtime.db.insert(registrationTicket).values({ id: genId(), code, expiresAt });
		return code;
	}

	const fetchInvitation = async (code: string) =>
		(await runtime.db.select().from(registrationTicket).where(eq(registrationTicket.code, code)))[0]!;

	const pendings = async (username: string) =>
		await runtime.db.select().from(userPending).where(eq(userPending.username, username));

	const signup = async (body: Record<string, unknown>) =>
		await signupWithApi(runtime, { password: PASSWORD, ...body }, ip);

	const complete = async (code: string) =>
		await signupPendingWithApi(deps, { body: { code }, headers: new Headers(), ip });

	const codeOf = (received: Mail) => /\/signup-complete\/(\w+)/.exec(received.body)?.[1];

	/** ログインの通知を除いた、登録のメール。 */
	const signupMails = () => mail.mails.filter(({ body }) => body.includes('Subject: Signup'));

	const receiveCode = () => {
		const code = codeOf(signupMails().at(-1)!);
		expect(code).toBeDefined();
		return code!;
	};

	async function expectCanSignin(username: string) {
		const result = await handleApiSigninFlow(deps, {
			body: { username, password: PASSWORD },
			headers: new Headers(),
			ip,
		});
		expect(result).toMatchObject({ status: 200, body: { finished: true } });
	}

	const codes = (results: PromiseSettledResult<unknown>[]) =>
		results.map((result) => (result.status === 'fulfilled' ? 'ok' : (result.reason as { code: string }).code)).sort();

	test('どちらも要らない設定では、そのまま登録してログインできる', async () => {
		configure({});
		const username = unique();
		expect(await signup({ username })).toMatchObject({ username, token: expect.any(String) });
		await expectCanSignin(username);
		expect(signupMails()).toHaveLength(0);
	});

	test('招待制では、招待コードを使って登録し、招待コードは使用済みになる', async () => {
		configure({ invitation: true });
		const username = unique();
		const invitationCode = await createInvitation();
		await expect(signup({ username })).rejects.toMatchObject({ code: 'INVITATION_REQUIRED' });
		await expect(signup({ username, invitationCode: 'wrong' })).rejects.toMatchObject({
			code: 'INVALID_INVITATION_CODE',
		});

		const account = await signup({ username, invitationCode });
		await expectCanSignin(username);
		expect(await fetchInvitation(invitationCode)).toMatchObject({ usedById: account!.id, usedAt: expect.any(Date) });
		await expect(signup({ username: unique(), invitationCode })).rejects.toMatchObject({
			code: 'INVALID_INVITATION_CODE',
		});
	});

	test('メール必須では、届いたリンクのコードで登録が終わり、ログインできる', async () => {
		configure({ email: true });
		const username = unique();
		const emailAddress = `${username}@example.test`;
		await expect(signup({ username })).rejects.toMatchObject({ code: 'EMAIL_REQUIRED_FOR_SIGNUP' });
		await expect(signup({ username, emailAddress: 'invalid' })).rejects.toMatchObject({
			code: 'INVALID_EMAIL_ADDRESS',
		});

		expect(await signup({ username, emailAddress })).toBeNull();
		expect(signupMails().map(({ to }) => to)).toEqual([emailAddress]);
		expect(await fetchLocalUserByUsernameFromDatabase(runtime.db, username)).toBeNull();

		const result = await complete(receiveCode());
		expect(result).toMatchObject({ status: 200, body: { finished: true, i: expect.any(String) } });
		await expectCanSignin(username);
		const user = await fetchLocalUserByUsernameFromDatabase(runtime.db, username);
		const [profile] = await runtime.db.select().from(userProfile).where(eq(userProfile.userId, user!.id));
		expect(profile).toMatchObject({ email: emailAddress, emailVerified: true });
	});

	test('両方が要る設定では、確認が済んだときに招待コードが使用済みになる', async () => {
		configure({ invitation: true, email: true });
		const username = unique();
		const emailAddress = `${username}@example.test`;
		const invitationCode = await createInvitation();
		await expect(signup({ username, emailAddress })).rejects.toMatchObject({ code: 'INVITATION_REQUIRED' });
		expect(await signup({ username, emailAddress, invitationCode })).toBeNull();
		expect((await fetchInvitation(invitationCode)).usedById).toBeNull();

		await complete(receiveCode());
		await expectCanSignin(username);
		const user = await fetchLocalUserByUsernameFromDatabase(runtime.db, username);
		expect(await fetchInvitation(invitationCode)).toMatchObject({ usedById: user!.id, pendingUserId: null });
	});

	test('1 つの招待コードは、同時に使っても 1 人だけが登録できる', async () => {
		configure({ invitation: true });
		const invitationCode = await createInvitation();
		const usernames = Array.from({ length: 5 }, unique);
		const results = await Promise.allSettled(usernames.map((username) => signup({ username, invitationCode })));
		expect(codes(results)).toEqual([...Array(4).fill('INVALID_INVITATION_CODE'), 'ok']);
		const users = await Promise.all(usernames.map((name) => fetchLocalUserByUsernameFromDatabase(runtime.db, name)));
		expect(users.filter((user) => user != null)).toHaveLength(1);
	});

	test('期限を過ぎた招待コードは使えず、期限内なら使える', async () => {
		configure({ invitation: true });
		const expired = await createInvitation(new Date(Date.now() - 1000));
		const active = await createInvitation(new Date(Date.now() + 60_000));
		await expect(signup({ username: unique(), invitationCode: expired })).rejects.toMatchObject({
			code: 'INVALID_INVITATION_CODE',
		});
		expect(await signup({ username: unique(), invitationCode: active })).not.toBeNull();
	});

	test('途中でやめても同じ招待コードでやり直せて、最後に申し込んだ登録だけが終わる', async () => {
		configure({ invitation: true, email: true });
		const invitationCode = await createInvitation();
		const [first, second] = [unique(), unique()];
		await signup({ username: first, emailAddress: `${first}@example.test`, invitationCode });
		const firstCode = receiveCode();
		await signup({ username: second, emailAddress: `${second}@example.test`, invitationCode });
		const secondCode = receiveCode();

		await expect(complete(firstCode)).rejects.toMatchObject({ code: 'INVALID_INVITATION_CODE' });
		expect(await fetchLocalUserByUsernameFromDatabase(runtime.db, first)).toBeNull();
		await complete(secondCode);
		await expectCanSignin(second);
	});

	test('メールを送れなければ登録を残さず、同じ招待コードでやり直せる', async () => {
		configure({ invitation: true, email: true });
		const username = unique();
		const body = { username, emailAddress: `${username}@example.test`, invitationCode: await createInvitation() };
		mail.state.rejects = true;
		await expect(signup(body)).rejects.toMatchObject({ code: 'EMAIL_SEND_FAILED' });
		expect(await pendings(username)).toHaveLength(0);

		mail.state.rejects = false;
		await signup(body);
		await complete(receiveCode());
		await expectCanSignin(username);
	});

	test('確認コードは 1 回だけ使え、期限を過ぎると使えない', async () => {
		configure({ email: true });
		const username = unique();
		await signup({ username, emailAddress: `${username}@example.test` });
		const code = receiveCode();
		const results = await Promise.allSettled([complete(code), complete(code), complete(code)]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		await expect(complete(code)).rejects.toMatchObject({ code: 'INVALID_CODE' });
		await expect(complete('unknown')).rejects.toMatchObject({ code: 'INVALID_CODE' });

		const late = unique();
		await signup({ username: late, emailAddress: `${late}@example.test` });
		await runtime.db
			.update(userPending)
			.set({ id: genId(Date.now() - 31 * 60 * 1000) })
			.where(eq(userPending.username, late));
		await expect(complete(receiveCode())).rejects.toMatchObject({ code: 'EXPIRED' });
		expect(await fetchLocalUserByUsernameFromDatabase(runtime.db, late)).toBeNull();
	});

	test('同じユーザー名や同じアドレスの確認待ちが重なっても、先に確認した登録だけが終わる', async () => {
		configure({ email: true });
		const username = unique();
		const codesByName: string[] = [];
		for (const local of [unique(), unique()]) {
			await signup({ username, emailAddress: `${local}@example.test` });
			codesByName.push(receiveCode());
		}
		await complete(codesByName[1]!);
		await expect(complete(codesByName[0]!)).rejects.toMatchObject({ code: 'DUPLICATED_USERNAME' });

		const emailAddress = `${unique()}@example.test`;
		const codesByAddress: string[] = [];
		for (const name of [unique(), unique()]) {
			await signup({ username: name, emailAddress });
			codesByAddress.push(receiveCode());
		}
		expect(codes(await Promise.allSettled(codesByAddress.map(complete)))).toEqual(['USED_EMAIL_ADDRESS', 'ok']);
		const profiles = await runtime.db.select().from(userProfile).where(eq(userProfile.email, emailAddress));
		expect(profiles).toHaveLength(1);
	});

	test('登録済みのアドレスでも応答は同じで、確認リンクの無いメールを送る', async () => {
		configure({ invitation: true, email: true });
		const registered = unique();
		const emailAddress = `${registered}@example.test`;
		await signup({ username: registered, emailAddress, invitationCode: await createInvitation() });
		await complete(receiveCode());
		mail.mails.length = 0;

		const username = unique();
		const invitationCode = await createInvitation();
		expect(await signup({ username, emailAddress, invitationCode })).toBeNull();
		expect(signupMails().map(({ to }) => to)).toEqual([emailAddress]);
		expect(signupMails()[0]!.body).toContain('already exists');
		expect(codeOf(signupMails()[0]!)).toBeUndefined();
		expect(await pendings(username)).toHaveLength(1);

		// 招待コードは未使用のままで、別のアドレスでやり直せる。
		await signup({ username, emailAddress: `${username}@example.test`, invitationCode });
		await complete(receiveCode());
		await expectCanSignin(username);
	});

	test('確認メールの送信は、宛先ごとに 1 時間 5 回まで', async () => {
		configure({ email: true });
		const emailAddress = `${unique()}@example.test`;
		for (let i = 0; i < 5; i++) await signup({ username: unique(), emailAddress });
		await expect(signup({ username: unique(), emailAddress: emailAddress.toUpperCase() })).rejects.toMatchObject({
			code: 'RATE_LIMIT_EXCEEDED',
		});
		expect(signupMails()).toHaveLength(5);
		expect(await signup({ username: unique(), emailAddress: `${unique()}@example.test` })).toBeNull();
	});

	test('メールの送信が設定されていなければ、メール必須の登録を断る', async () => {
		configure({ email: true, enableEmail: false });
		const username = unique();
		await expect(signup({ username, emailAddress: `${username}@example.test` })).rejects.toMatchObject({
			code: 'EMAIL_NOT_CONFIGURED',
		});
		expect(await pendings(username)).toHaveLength(0);
	});
});
