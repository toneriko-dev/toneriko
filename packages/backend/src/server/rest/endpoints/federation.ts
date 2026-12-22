/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { endpointMetas as federationContracts } from '@/server/rest/contracts/federation.js';
import { implementEndpoints } from '../endpoint-definition.js';
import type { ShellDependencies } from '../shell.js';
import { handleApiFederationUpdateRemoteUser } from '../activitypub/ap-person.js';
import {
	handleApiFederationFollowers,
	handleApiFederationFollowing,
	handleApiFederationInstances,
	handleApiFederationShowInstance,
	handleApiFederationStats,
	handleApiFederationUsers,
} from '../activitypub/federation.js';

export const federationEndpoints = implementEndpoints<ShellDependencies>()(federationContracts, {
	'federation/followers': async ({ deps, input, me }) => await handleApiFederationFollowers(deps, me, input),
	'federation/following': async ({ deps, input, me }) => await handleApiFederationFollowing(deps, me, input),
	'federation/instances': async ({ deps, input, me }) => await handleApiFederationInstances(deps, me, input),
	'federation/show-instance': async ({ deps, input, me }) => await handleApiFederationShowInstance(deps, me, input),
	'federation/update-remote-user': async ({ deps, input }) => {
		await handleApiFederationUpdateRemoteUser(deps, input);
	},
	'federation/users': async ({ deps, input, me }) => await handleApiFederationUsers(deps, me, input),
	'federation/stats': async ({ deps, me, input }) => await handleApiFederationStats(deps, me, input),
});
