/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout as delay } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { Worker } from 'bullmq';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { baseWorkerOptions, QUEUE } from '@/core/queue/const.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import {
	handleApiNotesDraftsCreate,
	handleApiNotesDraftsUpdate,
	notesDraftsCreateParamDef,
	notesDraftsUpdateParamDef,
} from '@/server/rest/note/note-drafts.js';
import { parseApiParams } from '@/server/rest/validation.js';

type CreateErrors = Parameters<typeof handleApiNotesDraftsCreate>[3];
type UpdateErrors = Parameters<typeof handleApiNotesDraftsUpdate>[3];

describe('予約投稿のジョブ登録', () => {
	let runtime: RuntimeDependencies;

	beforeAll(async () => {
		const config = loadConfig();
		config.valkey.jobQueue = { ...config.valkey.jobQueue, prefix: `note-draft-schedule-${process.pid}` };
		runtime = await createRuntimeDependencies(config);
	});

	afterAll(async () => {
		await runtime.postScheduledNoteQueue.obliterate({ force: true });
		await runtime.dispose();
	});

	async function createUser(): Promise<MiLocalUser> {
		const id = genId();
		return (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: { id, username: `draft${id}`, usernameLower: `draft${id}` },
			profile: { userId: id },
		})) as MiLocalUser;
	}

	const createDraft = async (me: MiLocalUser, scheduledAt: number) =>
		(
			await handleApiNotesDraftsCreate(
				runtime,
				me,
				parseApiParams(notesDraftsCreateParamDef, { text: 'before', scheduledAt, isActuallyScheduled: true }),
				{} as CreateErrors,
			)
		).createdDraft;
	const updateDraft = async (me: MiLocalUser, params: Record<string, unknown>) =>
		(
			await handleApiNotesDraftsUpdate(
				runtime,
				me,
				parseApiParams(notesDraftsUpdateParamDef, params),
				{} as UpdateErrors,
			)
		).updatedDraft;
	/** これから実行されるジョブ。 */
	const pendingJobs = async (draftId: string) =>
		(await runtime.postScheduledNoteQueue.getJobs(['waiting', 'delayed', 'prioritized'])).filter(
			(job) => job.data.noteDraftId === draftId,
		);

	/** 検証を通った後の保存を、予約日時を過ぎるまでロックで待たせる。 */
	async function saveAfter(time: number, lock: ReturnType<typeof sql>, save: () => Promise<unknown>): Promise<void> {
		const locked = Promise.withResolvers<void>();
		const holding = runtime.db.transaction(async (tx) => {
			await tx.execute(lock);
			locked.resolve();
			await delay(time - Date.now() + 50);
		});
		await locked.promise;
		await Promise.all([holding, save()]);
		expect(Date.now()).toBeGreaterThan(time);
	}

	test('作成の保存中に予約日時を過ぎても、ジョブを登録する', async () => {
		const me = await createUser();
		const scheduledAt = Date.now() + 1000;
		let draftId = '';
		await saveAfter(scheduledAt, sql`LOCK TABLE "note_draft" IN SHARE MODE`, async () => {
			draftId = (await createDraft(me, scheduledAt)).id;
		});

		const jobs = await pendingJobs(draftId);
		expect(jobs.map((job) => job.data.scheduledAt)).toEqual([scheduledAt]);
		expect(jobs[0]!.delay).toBe(0);
	});

	test.each([
		['日時を変える', (scheduledAt: number) => ({ scheduledAt }), 60 * 60 * 1000],
		['日時を変えない', () => ({}), 0],
	])('更新 (%s) の保存中に予約日時を過ぎても、ジョブが残る', async (_name, change, previousOffset) => {
		const me = await createUser();
		const scheduledAt = Date.now() + 1000;
		const draft = await createDraft(me, scheduledAt + previousOffset);
		await saveAfter(scheduledAt, sql`SELECT 1 FROM "note_draft" WHERE "id" = ${draft.id} FOR UPDATE`, () =>
			updateDraft(me, { draftId: draft.id, text: 'after', ...change(scheduledAt) }),
		);

		expect((await pendingJobs(draft.id)).map((job) => job.data.scheduledAt)).toEqual([scheduledAt]);
	});

	test('同じ日時のジョブが実行中のときに更新しても、更新後の内容を投稿するジョブを足す', async () => {
		const me = await createUser();
		const scheduledAt = Date.now() + 60_000;
		const draft = await createDraft(me, scheduledAt);
		const [job] = await pendingJobs(draft.id);
		await job!.promote();
		const worker = new Worker(QUEUE.POST_SCHEDULED_NOTE, null, {
			...baseWorkerOptions(runtime.config, QUEUE.POST_SCHEDULED_NOTE),
			autorun: false,
		});
		try {
			let active;
			do {
				active = await worker.getNextJob('test');
			} while (active != null && active.id !== job!.id);
			expect(await job!.getState()).toBe('active');

			await updateDraft(me, { draftId: draft.id, text: 'after' });

			expect((await pendingJobs(draft.id)).map((pending) => pending.data.scheduledAt)).toEqual([scheduledAt]);
		} finally {
			await worker.close(true);
		}
	});

	test('日時を変えると古いジョブを消し、予約をやめるとジョブを残さない', async () => {
		const me = await createUser();
		const first = Date.now() + 60 * 60 * 1000;
		const draft = await createDraft(me, first);
		await updateDraft(me, { draftId: draft.id, scheduledAt: first + 1000 });
		expect((await pendingJobs(draft.id)).map((job) => job.data.scheduledAt)).toEqual([first + 1000]);

		await updateDraft(me, { draftId: draft.id, isActuallyScheduled: false });
		expect(await pendingJobs(draft.id)).toEqual([]);
	});

	test('古いジョブの削除に失敗しても、更新は成功し、新しい日時のジョブは登録済みで、削除の予定が残る', async () => {
		const me = await createUser();
		const first = Date.now() + 60 * 60 * 1000;
		const draft = await createDraft(me, first);
		const getJob = vi.spyOn(runtime.postScheduledNoteQueue, 'getJob').mockRejectedValue(new Error('unavailable'));
		try {
			const updated = await updateDraft(me, { draftId: draft.id, scheduledAt: first + 1000 });
			expect(updated.scheduledAt).toBe(first + 1000);
		} finally {
			getJob.mockRestore();
		}
		expect((await pendingJobs(draft.id)).map((job) => job.data.scheduledAt)).toContain(first + 1000);
		const rows = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.name, 'scheduleNoteDraft'));
		expect(rows).toMatchObject([{ state: 'ready', data: { noteDraftId: draft.id, previousScheduledAt: first } }]);
		await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, rows[0]!.id));
	});
});
