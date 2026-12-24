/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert';
import * as crypto from 'node:crypto';
import { encode as encodeToCbor } from 'cbor2';
import * as Redis from 'ioredis';
import * as OTPAuth from 'otpauth';
import {
	fixtureConfig,
	openTestDatabase,
	unsetUserMfaInDatabase,
	updateUserInDatabase,
	updateUserProfileInDatabase,
} from '../fixtures.js';
import type { TestDatabase } from '../fixtures.js';
import { api, castAsError, signup } from '../utils.js';
import type {
	AuthenticationResponseJSON,
	AuthenticatorAssertionResponseJSON,
	AuthenticatorAttestationResponseJSON,
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
	RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type * as misskey from 'misskey-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
// 判別可能ユニオンの分岐を確定させる箇所だけ node:assert を使う。expect の matcher は `asserts` 述語を持たず、
// 判別子を検査しても後続のプロパティアクセスが型エラーになる。

describe('2要素認証', () => {
	let database: TestDatabase;

	const config = fixtureConfig;
	const password = 'test';

	// https://datatracker.ietf.org/doc/html/rfc8152
	// 各値は上記規格に基づく固定 fixture とする。
	const coseKtyEc2 = 2;
	const coseKid = 'meriadoc.brandybuck@buckland.example';
	const coseAlgEs256 = -7;
	const coseEc2CrvP256 = 1;
	const coseEc2X = '4932eaacc657565705e4287e7870ce3aad55545d99d35a98a472dc52880cfc8f';
	const coseEc2Y = '5ca68303bf2c0433473e3d5cb8586bc2c8c43a4945a496fce8dbeda8b23ab0b1';

	// この秘密鍵はテストデータとしてのみ使用する。
	const pemToSign =
		'-----BEGIN EC PRIVATE KEY-----\n' +
		'MHcCAQEEIHqe/keuXyolbXzgLOu+YFJjDBGWVgXc3QCXfyqwDPf2oAoGCCqGSM49\n' +
		'AwEHoUQDQgAESTLqrMZXVlcF5Ch+eHDOOq1VVF2Z01qYpHLcUogM/I9cpoMDvywE\n' +
		'M0c+PVy4WGvCyMQ6SUWklvzo2+2osjqwsQ==\n' +
		'-----END EC PRIVATE KEY-----\n';

	let redis: Redis.Redis;

	const currentOtpToken = (secret: string): string => {
		return OTPAuth.TOTP.generate({
			secret: OTPAuth.Secret.fromBase32(secret),
			digits: 6,
		});
	};

	// サーバーは同じ時間枠のトークンの再利用を拒否する。テストは同じ枠で何度も認証するので、
	// 使うたびにその秘密鍵の使用済み記録を消してから現在のトークンを作る。
	const otpToken = async (secret: string): Promise<string> => {
		const fingerprint = crypto.createHash('sha256').update(secret).digest('base64url');
		const pattern = `${config.valkey.primary.keyPrefix}2fa:used:*:${fingerprint}:*`;
		let cursor = '0';
		do {
			const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
			if (keys.length > 0) await redis.del(...keys);
			cursor = next;
		} while (cursor !== '0');
		return currentOtpToken(secret);
	};

	const enableTotp = async (user: misskey.entities.SignupResponse): Promise<string> => {
		const registerResponse = await api(
			'i/2fa/register',
			{
				password,
			},
			user,
		);
		expect(registerResponse.status).toBe(200);

		const doneResponse = await api(
			'i/2fa/done',
			{
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
		expect(doneResponse.status).toBe(200);

		return registerResponse.body.secret;
	};

	// 2FA・セキュリティキーの登録は利用者に残り、次のテストのログイン手順を変える。
	// 実行順に依存しないよう、テストごとに新しい利用者を作る。
	const signupUser = async (prefix: string): Promise<misskey.entities.SignupResponse> => {
		return await signup({ username: `${prefix}_${crypto.randomBytes(4).toString('hex')}`, password });
	};

	const invalidOtpToken = (secret: string): string => {
		return currentOtpToken(secret) === '000000' ? '000001' : '000000';
	};

	const rpIdHash = (): Buffer => {
		return crypto.createHash('sha256').update(Buffer.from(config.runtime.host, 'utf-8')).digest();
	};

	const keyDoneParam = (param: {
		token: string;
		keyName: string;
		credentialId: Uint8Array;
		creationOptions: PublicKeyCredentialCreationOptionsJSON;
	}): {
		token: string;
		password: string;
		name: string;
		credential: RegistrationResponseJSON;
	} => {
		// COSE 形式でエンコードした公開鍵
		const credentialPublicKey = encodeToCbor(
			new Map<number, unknown>([
				[-1, coseEc2CrvP256],
				[-2, Uint8Array.from(Buffer.from(coseEc2X, 'hex'))],
				[-3, Uint8Array.from(Buffer.from(coseEc2Y, 'hex'))],
				[1, coseKtyEc2],
				[2, coseKid],
				[3, coseAlgEs256],
			]),
		);

		// AuthenticatorAssertionResponse.authenticatorData
		// https://developer.mozilla.org/en-US/docs/Web/API/AuthenticatorAssertionResponse/authenticatorData
		const credentialIdLength = Buffer.allocUnsafe(2);
		credentialIdLength.writeUInt16BE(param.credentialId.length, 0);
		const authData = Buffer.concat([
			rpIdHash(), // rpIdHash(32)
			new Uint8Array([0x45]), // flags(1)
			new Uint8Array(4), // signCount(4)
			new Uint8Array(16), // AAGUID(16)
			credentialIdLength,
			param.credentialId,
			credentialPublicKey,
		]);

		const credentialIdBase64url = Buffer.from(param.credentialId).toString('base64url');

		return {
			password,
			token: param.token,
			name: param.keyName,
			credential: {
				id: credentialIdBase64url,
				rawId: credentialIdBase64url,
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({
							type: 'webauthn.create',
							challenge: param.creationOptions.challenge,
							origin: config.instance.url,
							androidPackageName: 'org.mozilla.firefox',
						}),
						'utf-8',
					).toString('base64url'),
					attestationObject: Buffer.from(
						encodeToCbor({
							fmt: 'none',
							attStmt: {},
							authData: new Uint8Array(authData),
						}),
					).toString('base64url'),
				} satisfies AuthenticatorAttestationResponseJSON,
				clientExtensionResults: {},
				type: 'public-key',
			} as RegistrationResponseJSON,
		};
	};

	const signinParam = (
		username: string,
	): {
		username: string;
		password: string;
		'g-recaptcha-response'?: string | null;
		'hcaptcha-response'?: string | null;
	} => {
		return {
			username,
			password,
			'g-recaptcha-response': null,
			'hcaptcha-response': null,
		};
	};

	const signinWithSecurityKeyParam = (param: {
		username: string;
		keyName: string;
		credentialId: Buffer;
		requestOptions: PublicKeyCredentialRequestOptionsJSON;
		signCount?: number;
	}): misskey.entities.SigninFlowRequest => {
		// AuthenticatorAssertionResponse.authenticatorData
		// https://developer.mozilla.org/en-US/docs/Web/API/AuthenticatorAssertionResponse/authenticatorData
		const signCount = Buffer.alloc(4);
		signCount.writeUInt32BE(param.signCount ?? 1);
		const authenticatorData = Buffer.concat([
			rpIdHash(),
			Buffer.from([0x05]), // flags(1)
			signCount,
		]);
		const clientDataJSONBuffer = Buffer.from(
			JSON.stringify({
				type: 'webauthn.get',
				challenge: param.requestOptions.challenge,
				origin: config.instance.url,
				androidPackageName: 'org.mozilla.firefox',
			}),
			'utf-8',
		);
		const hashedClientDataJson = crypto.createHash('sha256').update(clientDataJSONBuffer).digest();
		const privateKey = crypto.createPrivateKey(pemToSign);
		const signature = crypto
			.createSign('SHA256')
			.update(Buffer.concat([authenticatorData, hashedClientDataJson]))
			.sign(privateKey);
		return {
			username: param.username,
			password,
			credential: {
				id: param.credentialId.toString('base64url'),
				rawId: param.credentialId.toString('base64url'),
				response: {
					clientDataJSON: clientDataJSONBuffer.toString('base64url'),
					authenticatorData: authenticatorData.toString('base64url'),
					signature: signature.toString('base64url'),
				} satisfies AuthenticatorAssertionResponseJSON,
				clientExtensionResults: {},
				type: 'public-key',
			} as AuthenticationResponseJSON,
			'g-recaptcha-response': null,
			'hcaptcha-response': null,
		};
	};

	beforeAll(
		async () => {
			database = openTestDatabase();
			// 使用済み記録はキーを直接列挙して消すため、prefix を付けない接続を使う。
			redis = new Redis.Redis({ ...config.valkey.primary, keyPrefix: '' });
		},
		1000 * 60 * 2,
	);

	afterAll(async () => {
		await database.close();
		redis.disconnect();
	});

	test('が設定でき、OTPでログインでき、解除後はパスワードのみでログインできる。', async () => {
		const user = await signupUser('tfotp');
		const registerResponse = await api(
			'i/2fa/register',
			{
				password,
			},
			user,
		);
		expect(registerResponse.status).toBe(200);
		// クライアントが QR を生成できるよう、URL は secret を含む otpauth 形式にする。
		expect(registerResponse.body.url).toMatch(/^otpauth:\/\/totp\//);
		expect(registerResponse.body.secret).toEqual(expect.anything());
		expect(registerResponse.body.url).toContain(registerResponse.body.secret);
		expect(registerResponse.body.label).toBe(user.username);
		expect(registerResponse.body.issuer).toBe(config.runtime.host);

		const doneResponse = await api(
			'i/2fa/done',
			{
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
		expect(doneResponse.status).toBe(200);
		// バックアップコードは完了時の応答でしか受け取れない
		expect(doneResponse.body.backupCodes).toHaveLength(5);

		const iResponse = await api('i', {}, user);
		expect(iResponse.status).toBe(200);
		expect(iResponse.body.twoFactorEnabled).toBe(true);

		const signinWithoutTokenResponse = await api('signin-flow', {
			...signinParam(user.username),
		});
		expect(signinWithoutTokenResponse.status).toBe(200);
		expect(signinWithoutTokenResponse.body).toStrictEqual({
			finished: false,
			next: 'totp',
		});

		const signinResponse = await api('signin-flow', {
			...signinParam(user.username),
			token: await otpToken(registerResponse.body.secret),
		});
		expect(signinResponse.status).toBe(200);
		assert.strictEqual(signinResponse.body.finished, true);
		expect(signinResponse.body.i).toEqual(expect.anything());

		const unregisterResponse = await api(
			'i/2fa/unregister',
			{
				password,
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
		expect(unregisterResponse.status).toBe(204);

		// 解除後はパスワードだけでログインが完了する
		const signinWithoutTwoFactorResponse = await api('signin-flow', {
			...signinParam(user.username),
		});
		expect(signinWithoutTwoFactorResponse.status).toBe(200);
		assert.strictEqual(signinWithoutTwoFactorResponse.body.finished, true);
		expect(signinWithoutTwoFactorResponse.body.i).toEqual(expect.anything());
	});

	test('が設定でき、セキュリティキーでログインできる。', async () => {
		const user = await signupUser('tfkey');
		const registerResponse = await api(
			'i/2fa/register',
			{
				password,
			},
			user,
		);
		expect(registerResponse.status).toBe(200);

		const doneResponse = await api(
			'i/2fa/done',
			{
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
		expect(doneResponse.status).toBe(200);

		const registerKeyResponse = await api(
			'i/2fa/register-key',
			{
				password,
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
		expect(registerKeyResponse.status).toBe(200);
		expect(registerKeyResponse.body.rp).toEqual(expect.anything());
		expect(registerKeyResponse.body.challenge).toEqual(expect.anything());

		const keyName = 'example-key';
		const credentialId = crypto.randomBytes(0x41);
		const keyDoneResponse = await api(
			'i/2fa/key-done',
			keyDoneParam({
				token: await otpToken(registerResponse.body.secret),
				keyName,
				credentialId,
				creationOptions: registerKeyResponse.body,
			} as any) as any,
			user,
		);
		expect(keyDoneResponse.status).toBe(200);
		expect(keyDoneResponse.body.id).toBe(credentialId.toString('base64url'));
		expect(keyDoneResponse.body.name).toBe(keyName);

		const signinResponse = await api('signin-flow', {
			...signinParam(user.username),
		});
		expect(signinResponse.status).toBe(200);
		assert.strictEqual(signinResponse.body.finished, false);
		assert.strictEqual(signinResponse.body.next, 'passkey');
		expect(signinResponse.body.authRequest.challenge).toEqual(expect.anything());
		expect(signinResponse.body.authRequest.allowCredentials).toEqual(expect.anything());
		expect(
			signinResponse.body.authRequest.allowCredentials && signinResponse.body.authRequest.allowCredentials[0]?.id,
		).toBe(credentialId.toString('base64url'));

		const signinResponse2 = await api(
			'signin-flow',
			signinWithSecurityKeyParam({
				username: user.username,
				keyName,
				credentialId,
				requestOptions: signinResponse.body.authRequest,
			}),
		);
		expect(signinResponse2.status).toBe(200);
		assert.strictEqual(signinResponse2.body.finished, true);
		expect(signinResponse2.body.i).toEqual(expect.anything());

		await api(
			'i/2fa/unregister',
			{
				password,
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
	});

	test('が設定でき、セキュリティキーでパスワードレスログインできる。', async () => {
		const user = await signupUser('tfpwl');
		const registerResponse = await api(
			'i/2fa/register',
			{
				password,
			},
			user,
		);
		expect(registerResponse.status).toBe(200);

		const doneResponse = await api(
			'i/2fa/done',
			{
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
		expect(doneResponse.status).toBe(200);

		const registerKeyResponse = await api(
			'i/2fa/register-key',
			{
				token: await otpToken(registerResponse.body.secret),
				password,
			},
			user,
		);
		expect(registerKeyResponse.status).toBe(200);

		const keyName = 'example-key';
		const credentialId = crypto.randomBytes(0x41);
		const keyDoneResponse = await api(
			'i/2fa/key-done',
			keyDoneParam({
				token: await otpToken(registerResponse.body.secret),
				keyName,
				credentialId,
				creationOptions: registerKeyResponse.body,
			} as any) as any,
			user,
		);
		expect(keyDoneResponse.status).toBe(200);

		const passwordLessResponse = await api(
			'i/2fa/password-less',
			{
				value: true,
			},
			user,
		);
		expect(passwordLessResponse.status).toBe(204);

		const iResponse = await api('i', {}, user);
		expect(iResponse.status).toBe(200);
		expect(iResponse.body.usePasswordLessLogin).toBe(true);

		const signinResponse = await api('signin-flow', {
			...signinParam(user.username),
			password: '',
		});
		expect(signinResponse.status).toBe(200);
		assert.strictEqual(signinResponse.body.finished, false);
		assert.strictEqual(signinResponse.body.next, 'passkey');
		expect(signinResponse.body.authRequest.challenge).toEqual(expect.anything());
		expect(signinResponse.body.authRequest.allowCredentials).toEqual(expect.anything());

		const signinResponse2 = await api('signin-flow', {
			...signinWithSecurityKeyParam({
				username: user.username,
				keyName,
				credentialId,
				requestOptions: signinResponse.body.authRequest,
			} as any),
			password: '',
		});
		expect(signinResponse2.status).toBe(200);
		assert.strictEqual(signinResponse2.body.finished, true);
		expect(signinResponse2.body.i).toEqual(expect.anything());

		await api(
			'i/2fa/unregister',
			{
				password,
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
	});

	test('専用パスキーサインインが完了し、不正なcontext・credential・ユーザー状態を拒否する。', async () => {
		const passkeyUser = await signup({ username: `pk_${crypto.randomBytes(4).toString('hex')}`, password });
		const registerResponse = await api('i/2fa/register', { password }, passkeyUser);
		expect(registerResponse.status).toBe(200);

		const doneResponse = await api(
			'i/2fa/done',
			{
				token: await otpToken(registerResponse.body.secret),
			},
			passkeyUser,
		);
		expect(doneResponse.status).toBe(200);

		const registerKeyResponse = await api(
			'i/2fa/register-key',
			{
				password,
				token: await otpToken(registerResponse.body.secret),
			},
			passkeyUser,
		);
		expect(registerKeyResponse.status).toBe(200);

		const credentialId = crypto.randomBytes(0x41);
		const keyDoneResponse = await api(
			'i/2fa/key-done',
			keyDoneParam({
				token: await otpToken(registerResponse.body.secret),
				keyName: 'dedicated-signin-key',
				credentialId,
				creationOptions: registerKeyResponse.body,
			} as any) as any,
			passkeyUser,
		);
		expect(keyDoneResponse.status).toBe(200);

		let lastPasskeyCallAt = 0;
		const callPasskey = async <P extends misskey.entities.SigninWithPasskeyRequest>(params: P) => {
			const wait = lastPasskeyCallAt + 300 - Date.now();
			if (wait > 0) {
				await new Promise((resolve) => setTimeout(resolve, wait));
			}
			lastPasskeyCallAt = Date.now();
			return await api('signin-with-passkey', params);
		};

		let signCount = 0;
		const createCredential = async (id = credentialId) => {
			const init = await callPasskey({});
			expect(init.status).toBe(200);
			const request = signinWithSecurityKeyParam({
				username: passkeyUser.username,
				keyName: 'dedicated-signin-key',
				credentialId: id,
				requestOptions: init.body.option,
				signCount: ++signCount,
			});
			assert.ok(request.credential);
			return { context: init.body.context, credential: request.credential };
		};

		try {
			const contextMismatch = await createCredential();
			const contextMismatchResponse = await callPasskey({
				...contextMismatch,
				context: crypto.randomUUID(),
			});
			expect(contextMismatchResponse.status).toBe(403);
			expect(castAsError(contextMismatchResponse.body as any).error.id).toBe('2d16e51c-007b-4edd-afd2-f7dd02c947f6');

			const invalidCredential = await createCredential(crypto.randomBytes(0x41));
			const invalidCredentialResponse = await callPasskey(invalidCredential);
			expect(invalidCredentialResponse.status).toBe(403);
			expect(castAsError(invalidCredentialResponse.body as any).error.id).toBe('36b96a7d-b547-412d-aeed-2d611cdc8cdc');

			const passwordlessDisabled = await callPasskey(await createCredential());
			expect(passwordlessDisabled.status).toBe(403);
			expect(castAsError(passwordlessDisabled.body as any).error.id).toBe('2d84773e-f7b7-4d0b-8f72-bb69b584c912');

			await updateUserProfileInDatabase(database, passkeyUser.id, { usePasswordLessLogin: true });
			await updateUserInDatabase(database, passkeyUser.id, { isSuspended: true });

			const suspended = await callPasskey(await createCredential());
			expect(suspended.status).toBe(403);
			expect(castAsError(suspended.body as any).error.id).toBe('e03a5f46-d309-4865-9b69-56282d94e1eb');

			await updateUserInDatabase(database, passkeyUser.id, { isSuspended: false, isDeleted: true });
			const deleting = await callPasskey(await createCredential());
			expect(deleting.status).toBe(403);
			expect(castAsError(deleting.body as any).error.id).toBe('652f899f-66d4-490e-993e-6606c8ec04c3');

			await updateUserInDatabase(database, passkeyUser.id, { isDeleted: false });

			// パスワード後の 2FA で発行された challenge を、context にユーザー ID を入れてパスキー側で使わせない。
			const twoFactorChallenge = await api('signin-flow', {
				username: passkeyUser.username,
				password,
				'g-recaptcha-response': null,
				'hcaptcha-response': null,
			});
			assert.strictEqual(twoFactorChallenge.body.finished, false);
			assert.strictEqual(twoFactorChallenge.body.next, 'passkey');
			const crossFlow = signinWithSecurityKeyParam({
				username: passkeyUser.username,
				keyName: 'dedicated-signin-key',
				credentialId,
				requestOptions: twoFactorChallenge.body.authRequest,
				signCount: ++signCount,
			});
			assert.ok(crossFlow.credential);
			const crossFlowResponse = await callPasskey({ context: passkeyUser.id, credential: crossFlow.credential });
			expect(crossFlowResponse.status).toBe(400);
			expect(castAsError(crossFlowResponse.body as any).error.id).toBe('1658cc2e-4495-461f-aee4-d403cdf073c1');

			const completed = await callPasskey(await createCredential());
			expect(completed.status).toBe(200);
			const completedBody = completed.body as unknown as misskey.entities.SigninWithPasskeyResponse;
			expect(completedBody.signinResponse.finished).toBe(true);
			expect(completedBody.signinResponse.i).toEqual(expect.anything());
		} finally {
			await updateUserInDatabase(database, passkeyUser.id, { isSuspended: false, isDeleted: false });
			await updateUserProfileInDatabase(database, passkeyUser.id, { usePasswordLessLogin: false });
			await api(
				'i/2fa/unregister',
				{
					password,
					token: await otpToken(registerResponse.body.secret),
				},
				passkeyUser,
			);
		}
	});

	test('が設定でき、設定したセキュリティキーの名前を変更・削除できる。', async () => {
		const user = await signupUser('tfren');
		const registerResponse = await api(
			'i/2fa/register',
			{
				password,
			},
			user,
		);
		expect(registerResponse.status).toBe(200);

		const doneResponse = await api(
			'i/2fa/done',
			{
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
		expect(doneResponse.status).toBe(200);

		const registerKeyResponse = await api(
			'i/2fa/register-key',
			{
				token: await otpToken(registerResponse.body.secret),
				password,
			},
			user,
		);
		expect(registerKeyResponse.status).toBe(200);

		const keyName = 'example-key';
		const credentialId = crypto.randomBytes(0x41);
		const keyDoneResponse = await api(
			'i/2fa/key-done',
			keyDoneParam({
				token: await otpToken(registerResponse.body.secret),
				keyName,
				credentialId,
				creationOptions: registerKeyResponse.body,
			} as any) as any,
			user,
		);
		expect(keyDoneResponse.status).toBe(200);

		const renamedKey = 'other-key';
		const updateKeyResponse = await api(
			'i/2fa/update-key',
			{
				name: renamedKey,
				credentialId: credentialId.toString('base64url'),
			},
			user,
		);
		expect(updateKeyResponse.status).toBe(200);

		const iResponse = await api('i', {}, user);
		expect(iResponse.status).toBe(200);
		assert.ok(iResponse.body.securityKeysList);
		const securityKeys = iResponse.body.securityKeysList.filter(
			(s: { id: string }) => s.id === credentialId.toString('base64url'),
		);
		expect(securityKeys).toHaveLength(1);
		const securityKey = securityKeys[0];
		assert.ok(securityKey);
		expect(securityKey.name).toBe(renamedKey);
		expect(securityKey.lastUsed).toEqual(expect.anything());

		// 登録したキーをすべて削除すると、キー無しの状態に戻ることを確かめる。
		const beforeIResponse = await api('i', {}, user);
		expect(beforeIResponse.status).toBe(200);
		assert.ok(beforeIResponse.body.securityKeysList);
		for (const key of beforeIResponse.body.securityKeysList) {
			const removeKeyResponse = await api(
				'i/2fa/remove-key',
				{
					token: await otpToken(registerResponse.body.secret),
					password,
					credentialId: key.id,
				},
				user,
			);
			expect(removeKeyResponse.status).toBe(200);
		}

		const afterIResponse = await api('i', {}, user);
		expect(afterIResponse.status).toBe(200);
		expect(afterIResponse.body.securityKeys).toBe(false);

		const signinResponse = await api('signin-flow', {
			...signinParam(user.username),
			token: await otpToken(registerResponse.body.secret),
		});
		expect(signinResponse.status).toBe(200);
		assert.strictEqual(signinResponse.body.finished, true);
		expect(signinResponse.body.i).toEqual(expect.anything());

		await api(
			'i/2fa/unregister',
			{
				password,
				token: await otpToken(registerResponse.body.secret),
			},
			user,
		);
	});

	test('の設定・解除で TOTP を間違えたら 400 で返し、設定を変えない。', async () => {
		const user = await signup({ username: `tfbad_${crypto.randomBytes(4).toString('hex')}`, password });

		const notStarted = await api('i/2fa/done', { token: '000000' }, user);
		expect(notStarted.status).toBe(400);
		expect(castAsError(notStarted.body as any).error.code).toBe('TWO_FACTOR_NOT_STARTED');

		const registered = await api('i/2fa/register', { password }, user);
		expect(registered.status).toBe(200);
		const wrongDone = await api('i/2fa/done', { token: invalidOtpToken(registered.body.secret) }, user);
		expect(wrongDone.status).toBe(400);
		expect(castAsError(wrongDone.body as any).error.code).toBe('TWO_FACTOR_AUTHENTICATION_FAILED');

		const secret = await enableTotp(user);
		for (const endpoint of ['i/2fa/unregister', 'i/2fa/register'] as const) {
			const res = await api(endpoint, { password, token: invalidOtpToken(secret) }, user);
			expect(res.status).toBe(400);
			expect(castAsError(res.body as any).error.code).toBe('TWO_FACTOR_AUTHENTICATION_FAILED');
		}
		expect((await api('i', {}, user)).body.twoFactorEnabled).toBe(true);
	});

	test('が有効な場合、パスワード変更はTOTPなしまたは不正なTOTPでは失敗し、パスワードを変更しない。', async () => {
		const user = await signup({ username: `tfcp_${crypto.randomBytes(4).toString('hex')}`, password });
		const secret = await enableTotp(user);
		const newPassword = 'new-password';

		const assertPasswordUnchanged = async (): Promise<void> => {
			const oldPasswordResponse = await api('signin-flow', {
				username: user.username,
				password,
				token: await otpToken(secret),
			});
			expect(oldPasswordResponse.status).toBe(200);
			assert.strictEqual(oldPasswordResponse.body.finished, true);

			const newPasswordResponse = await api('signin-flow', {
				username: user.username,
				password: newPassword,
			});
			expect(newPasswordResponse.status).toBe(403);
		};

		try {
			const missingTokenResponse = await api(
				'i/change-password',
				{
					currentPassword: password,
					newPassword,
				},
				user,
			);
			// 2FA 失敗は利用者の入力不備なので、明示的な API エラーを返す。
			expect(missingTokenResponse.status, JSON.stringify(missingTokenResponse.body)).toBe(400);
			expect(castAsError(missingTokenResponse.body as any).error.code).toBe('TWO_FACTOR_AUTHENTICATION_FAILED');
			await assertPasswordUnchanged();

			const invalidTokenResponse = await api(
				'i/change-password',
				{
					currentPassword: password,
					newPassword,
					token: invalidOtpToken(secret),
				},
				user,
			);
			expect(invalidTokenResponse.status, JSON.stringify(invalidTokenResponse.body)).toBe(400);
			expect(castAsError(invalidTokenResponse.body as any).error.code).toBe('TWO_FACTOR_AUTHENTICATION_FAILED');
			await assertPasswordUnchanged();
		} finally {
			await api(
				'i/2fa/unregister',
				{
					password,
					token: await otpToken(secret),
				},
				user,
			);
		}
	});

	test('が有効な場合、メールアドレス変更はTOTPなしまたは不正なTOTPでは失敗し、メールアドレスを変更しない。', async () => {
		const user = await signup({ username: `tfem_${crypto.randomBytes(4).toString('hex')}`, password });
		const secret = await enableTotp(user);
		const beforeResponse = await api('i', {}, user);
		expect(beforeResponse.status).toBe(200);

		const assertEmailUnchanged = async (): Promise<void> => {
			const afterResponse = await api('i', {}, user);
			expect(afterResponse.status).toBe(200);
			expect(afterResponse.body.email).toBe(beforeResponse.body.email);
			expect(afterResponse.body.emailVerified).toBe(beforeResponse.body.emailVerified);
		};

		try {
			const missingTokenResponse = await api(
				'i/update-email',
				{
					password,
					email: 'missing-token@example.com',
				},
				user,
			);
			expect(missingTokenResponse.status, JSON.stringify(missingTokenResponse.body)).toBe(400);
			expect(castAsError(missingTokenResponse.body as any).error.code).toBe('TWO_FACTOR_AUTHENTICATION_FAILED');
			await assertEmailUnchanged();

			const invalidTokenResponse = await api(
				'i/update-email',
				{
					password,
					email: 'invalid-token@example.com',
					token: invalidOtpToken(secret),
				},
				user,
			);
			expect(invalidTokenResponse.status, JSON.stringify(invalidTokenResponse.body)).toBe(400);
			expect(castAsError(invalidTokenResponse.body as any).error.code).toBe('TWO_FACTOR_AUTHENTICATION_FAILED');
			await assertEmailUnchanged();
		} finally {
			await api(
				'i/2fa/unregister',
				{
					password,
					token: await otpToken(secret),
				},
				user,
			);
		}
	});

	test('が有効な場合、アカウント削除はTOTPなしまたは不正なTOTPでは失敗し、アカウントを削除しない。', async () => {
		const user = await signup({ username: `tfdel_${crypto.randomBytes(4).toString('hex')}`, password });
		const secret = await enableTotp(user);

		const assertAccountNotDeleted = async (): Promise<void> => {
			const iResponse = await api('i', {}, user);
			expect(iResponse.status).toBe(200);
			expect(iResponse.body.isDeleted).toBe(false);
		};

		try {
			const missingTokenResponse = await api(
				'i/delete-account',
				{
					password,
				},
				user,
			);
			expect(missingTokenResponse.status, JSON.stringify(missingTokenResponse.body)).toBe(400);
			expect(castAsError(missingTokenResponse.body as any).error.code).toBe('TWO_FACTOR_AUTHENTICATION_FAILED');
			await assertAccountNotDeleted();

			const invalidTokenResponse = await api(
				'i/delete-account',
				{
					password,
					token: invalidOtpToken(secret),
				},
				user,
			);
			expect(invalidTokenResponse.status, JSON.stringify(invalidTokenResponse.body)).toBe(400);
			expect(castAsError(invalidTokenResponse.body as any).error.code).toBe('TWO_FACTOR_AUTHENTICATION_FAILED');
			await assertAccountNotDeleted();
		} finally {
			await api(
				'i/2fa/unregister',
				{
					password,
					token: await otpToken(secret),
				},
				user,
			);
		}
	});

	test('の設定用の秘密鍵は、設定の完了・本人による解除・管理者による解除の後には使えない。', async () => {
		const user = await signupUser('tfonce');
		const retry = async (secret: string): Promise<void> => {
			const response = await api('i/2fa/done', { token: await otpToken(secret) }, user);
			expect(response.status, JSON.stringify(response.body)).toBe(400);
			expect(castAsError(response.body as any).error.code).toBe('TWO_FACTOR_NOT_STARTED');
		};
		const start = async (): Promise<string> => {
			const response = await api('i/2fa/register', { password }, user);
			expect(response.status).toBe(200);
			return response.body.secret;
		};

		// 完了の後
		const firstSecret = await enableTotp(user);
		await retry(firstSecret);

		// 設定をやり直している途中で、本人が解除した後
		const replacing = await api('i/2fa/register', { password, token: await otpToken(firstSecret) }, user);
		expect(replacing.status).toBe(200);
		const unregistered = await api('i/2fa/unregister', { password, token: await otpToken(firstSecret) }, user);
		expect(unregistered.status).toBe(204);
		await retry(firstSecret);
		await retry(replacing.body.secret);
		expect((await api('i', {}, user)).body.twoFactorEnabled).toBe(false);

		// 設定の途中で、管理者が解除した後
		const pending = await start();
		await unsetUserMfaInDatabase(database, user.id);
		await retry(pending);

		// 設定し直せる
		await enableTotp(user);
		expect((await api('i', {}, user)).body.twoFactorEnabled).toBe(true);
	});

	test('のTOTPトークンは一度使うと同じトークンは再利用できない。', async () => {
		const user = await signupUser('tfreu');
		const registerResponse = await api(
			'i/2fa/register',
			{
				password,
			},
			user,
		);
		expect(registerResponse.status).toBe(200);

		const sharedOtpToken = await otpToken(registerResponse.body.secret);
		const doneResponse = await api(
			'i/2fa/done',
			{
				token: sharedOtpToken,
			},
			user,
		);
		expect(doneResponse.status).toBe(200);

		try {
			const signinResponse = await api('signin-flow', {
				...signinParam(user.username),
				token: sharedOtpToken,
			});
			expect(signinResponse.status).toBe(403);
		} finally {
			await api(
				'i/2fa/unregister',
				{
					password,
					token: await otpToken(registerResponse.body.secret),
				},
				user,
			);
		}
	});
});
