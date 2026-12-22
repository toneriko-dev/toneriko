/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as hashtagsContracts } from '@/server/rest/contracts/hashtags.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import type * as Redis from 'ioredis';
import { z } from 'zod';
import {
	fetchHashtagByNameFromDatabase,
	listHashtagsFromDatabase,
	searchHashtagNamesFromDatabase,
} from '@/core/hashtag/hashtag-store.js';
import type { HashtagSort } from '@/core/hashtag/hashtag-store.js';
import { listUsersByTagFromDatabase } from '@/core/user/user-store.js';
import { MAX_NORMALIZED_TAG_LENGTH, normalizeForSearch } from '@/misc/normalize-for-search.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiHashtag } from '@/models/Hashtag.js';
import type { MiUser } from '@/models/User.js';
import { packUserDetailedMany } from '../user/user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import type { MeDetailedApiResponse, UserDetailedNotMeApiResponse } from '../user/user.js';
import { parseApiParams } from '../validation.js';
import { HASHTAG_RANKING_WINDOW, readFeaturedRanking } from '@/core/featured/featured-ranking.js';
import { formatHashtagUsersWindow } from '@/core/hashtag/hashtag-ranking.js';

export type HashtagDependencies = UserPackingDependencies & {
	redis: Redis.Redis;
};

export const hashtagsTrendParamDef = z.object({});

export const hashtagsListParamDef = z.object({
	limit: z.int().min(1).max(100).optional().default(10),
	attachedToUserOnly: z.boolean().optional().default(false),
	attachedToLocalUserOnly: z.boolean().optional().default(false),
	attachedToRemoteUserOnly: z.boolean().optional().default(false),
	sort: z.enum([
		'+mentionedUsers',
		'-mentionedUsers',
		'+mentionedLocalUsers',
		'-mentionedLocalUsers',
		'+mentionedRemoteUsers',
		'-mentionedRemoteUsers',
		'+attachedUsers',
		'-attachedUsers',
		'+attachedLocalUsers',
		'-attachedLocalUsers',
		'+attachedRemoteUsers',
		'-attachedRemoteUsers',
	]),
});

export const hashtagsSearchParamDef = z.object({
	limit: z.int().min(1).max(100).optional().default(10),
	query: z.string(),
	offset: z.int().nonnegative().optional().default(0),
});

export const hashtagsShowParamDef = z.object({
	tag: z.string().max(MAX_NORMALIZED_TAG_LENGTH),
});

async function fetchHashtagCharts(
	redis: Redis.Redis,
	hashtags: string[],
	range: number,
): Promise<Record<string, number[]>> {
	const now = new Date();
	now.setMinutes(Math.floor(now.getMinutes() / 10) * 10, 0, 0);

	const redisPipeline = redis.pipeline();

	for (let i = 0; i < range; i++) {
		const window = formatHashtagUsersWindow(now);
		for (const hashtag of hashtags) {
			redisPipeline.pfcount(`hashtagUsers:${hashtag}:${window}`);
		}
		now.setMinutes(now.getMinutes() - 10, 0, 0);
	}

	const result = await redisPipeline.exec();
	if (result == null) {
		return {};
	}

	const charts: Record<string, number[]> = {};
	for (const hashtag of hashtags) {
		charts[hashtag] = [];
	}

	for (let i = 0; i < range; i++) {
		for (let j = 0; j < hashtags.length; j++) {
			const hashtag = hashtags[j];
			const entry = result[i * hashtags.length + j];
			if (hashtag == null || entry == null || typeof entry[1] !== 'number') {
				throw new Error('Hashtag chart pipeline returned an incomplete result');
			}
			const chart = charts[hashtag];
			if (chart == null) {
				throw new Error(`Hashtag chart is missing for ${hashtag}`);
			}
			chart.push(entry[1]);
		}
	}

	return charts;
}

function packApiHashtag(src: MiHashtag): Packed<'Hashtag'> {
	return {
		tag: src.name,
		mentionedUsersCount: src.mentionedUsersCount,
		mentionedLocalUsersCount: src.mentionedLocalUsersCount,
		mentionedRemoteUsersCount: src.mentionedRemoteUsersCount,
		attachedUsersCount: src.attachedUsersCount,
		attachedLocalUsersCount: src.attachedLocalUsersCount,
		attachedRemoteUsersCount: src.attachedRemoteUsersCount,
	};
}

export async function handleApiHashtagsTrend(
	deps: HashtagDependencies,
	body: Record<string, unknown>,
): Promise<
	{
		tag: string;
		chart: number[];
		usersCount: number;
	}[]
> {
	parseApiParams(hashtagsTrendParamDef, body);
	const ranking = await readFeaturedRanking(deps.redis, 'featuredHashtagsRanking', HASHTAG_RANKING_WINDOW, 10);
	const charts = ranking.length === 0 ? {} : await fetchHashtagCharts(deps.redis, ranking, 20);

	return ranking.map((tag) => {
		const chart = charts[tag];
		if (chart == null) {
			throw new Error(`Hashtag chart is missing for ${tag}`);
		}

		return {
			tag,
			chart,
			usersCount: Math.max(...chart),
		};
	});
}

export async function handleApiHashtagsList(
	deps: HashtagDependencies,
	params: Params<typeof hashtagsListParamDef>,
): Promise<Packed<'Hashtag'>[]> {
	const tags = await listHashtagsFromDatabase(deps.db, {
		limit: params.limit,
		attachedToUserOnly: params.attachedToUserOnly,
		attachedToLocalUserOnly: params.attachedToLocalUserOnly,
		attachedToRemoteUserOnly: params.attachedToRemoteUserOnly,
		sort: params.sort as HashtagSort,
	});

	return tags.map(packApiHashtag);
}

export async function handleApiHashtagsSearch(
	deps: HashtagDependencies,
	params: Params<typeof hashtagsSearchParamDef>,
): Promise<string[]> {
	return await searchHashtagNamesFromDatabase(deps.db, {
		query: params.query,
		limit: params.limit,
		offset: params.offset,
	});
}

export async function handleApiHashtagsShow(
	deps: HashtagDependencies,
	params: Params<typeof hashtagsShowParamDef>,
	errors: ContractErrors<(typeof hashtagsContracts)['hashtags/show']>,
): Promise<Packed<'Hashtag'>> {
	const hashtag = await fetchHashtagByNameFromDatabase(deps.db, normalizeForSearch(params.tag));
	if (hashtag == null) {
		throw errors.noSuchHashtag();
	}

	return packApiHashtag(hashtag);
}

export const hashtagsUsersParamDef = z.object({
	tag: z.string().max(MAX_NORMALIZED_TAG_LENGTH),
	limit: z.int().min(1).max(100).optional().default(10),
	offset: z.int().nonnegative().optional().default(0),
	sort: z.enum(['+follower', '-follower', '+createdAt', '-createdAt', '+updatedAt', '-updatedAt']),
	state: z.enum(['all', 'alive']).optional().default('all'),
	origin: z.enum(['combined', 'local', 'remote']).optional().default('local'),
});

export async function handleApiHashtagsUsers(
	deps: HashtagDependencies,
	me: { id: MiUser['id'] } | null | undefined,
	params: Params<typeof hashtagsUsersParamDef>,
): Promise<(MeDetailedApiResponse | UserDetailedNotMeApiResponse)[]> {
	const tag = normalizeForSearch(params.tag);

	const users = await listUsersByTagFromDatabase(deps.db, {
		tag,
		limit: params.limit,
		offset: params.offset,
		sort: params.sort,
		state: params.state,
		origin: params.origin,
	});

	return (await packUserDetailedMany(deps, users, me)).filter((user) => user != null);
}
