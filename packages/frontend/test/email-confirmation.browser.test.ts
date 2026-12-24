/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import SignupComplete from '@/pages/signup-complete.vue';
import VerifyEmail from '@/pages/verify-email.vue';
import { misskeyApi } from '@/utility/misskey-api.js';

vi.mock('@/os.js', () => ({ alert: vi.fn(), popup: vi.fn(), popupMenu: vi.fn() }));
vi.mock('@/accounts.js', () => ({ login: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

test.each([
	{ page: '登録', component: SignupComplete, code: 'USED_EMAIL_ADDRESS', text: i18n.ts._signup.emailTaken },
	{ page: '登録', component: SignupComplete, code: 'EXPIRED', text: i18n.ts.emailVerificationFailedError },
	{ page: '変更', component: VerifyEmail, code: 'USED_EMAIL_ADDRESS', text: i18n.ts.emailUsedByAnotherAccount },
	{ page: '変更', component: VerifyEmail, code: 'NO_SUCH_CODE', text: i18n.ts.emailVerificationFailedError },
])('$page の確認ページは、$code の理由を表示する', async ({ component, code, text }) => {
	vi.mocked(misskeyApi).mockRejectedValue({ code });
	const { container } = render(component, {
		props: { code: 'code' },
		global: { stubs: { PageWithAnimBg: { template: '<div><slot></slot></div>' }, MkEllipsis: true } },
	});
	const form = container.querySelector('form');
	assert(form != null);
	await fireEvent.submit(form);
	await waitFor(() => expect(os.alert).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', text })));
});
