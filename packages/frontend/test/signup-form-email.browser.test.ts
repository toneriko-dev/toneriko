/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import MkSignupDialogForm from '@/features/auth/components/MkSignupDialog.Form.vue';
import { misskeyApi } from '@/utility/misskey-api.js';

vi.mock('@/instance.js', () => ({ instance: { emailRequiredForSignup: true } }));
vi.mock('@/os.js', () => ({ alert: vi.fn(), popup: vi.fn(), popupMenu: vi.fn() }));
vi.mock('@/accounts.js', () => ({ login: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn(async () => ({ available: true })) }));

afterEach(cleanup);

test('メールアドレスが必須のサーバーでは、入力すると登録でき、入力中はサーバーに問い合わせない', async () => {
	const { container } = render(MkSignupDialogForm, {
		global: { directives: { tooltip: {}, 'adaptive-border': {} }, stubs: ['MkLoading'] },
	});
	const input = (name: string) => {
		const field = container.querySelector(`[data-cy-signup-${name}] input, input[data-cy-signup-${name}]`);
		assert(field instanceof HTMLInputElement, name);
		return field;
	};
	const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
	assert(submit != null);

	await fireEvent.update(input('username'), 'alice');
	await fireEvent.update(input('password'), 'password');
	await fireEvent.update(input('password-retype'), 'password');
	await waitFor(() => expect(misskeyApi).toHaveBeenCalledOnce());
	expect(submit.disabled).toBe(true);

	await fireEvent.update(input('email'), 'alice@example.com');
	await waitFor(() => expect(submit.disabled).toBe(false));
	expect(vi.mocked(misskeyApi).mock.calls.map(([endpoint]) => endpoint)).toEqual(['username/available']);

	// 形式の正しくない値は、送信の前にブラウザが止める。
	expect(input('email').checkValidity()).toBe(true);
	await fireEvent.update(input('email'), 'invalid-email');
	expect(input('email').checkValidity()).toBe(false);
});
