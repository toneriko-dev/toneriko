<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions" :tabs="headerTabs">
	<div class="_spacer _columnText">
		<div class="_gaps">
			<MkFolder>
				<template #label>{{ i18n.ts._role.baseRole }}</template>
				<template #footer>
					<MkButton primary rounded @click="updateBaseRole">{{ i18n.ts.save }}</MkButton>
				</template>
				<div class="_gaps_s">
					<MkInput v-model="baseRoleQ" type="search">
						<template #prefix><i class="ti ti-search"></i></template>
					</MkInput>

					<XPolicyEditor
						v-model:rolePolicies="policies"
						:isBaseRole="true"
						:roleQuery="baseRoleQ"
					/>
				</div>
			</MkFolder>
			<MkButton primary rounded @click="create"><i class="ti ti-plus"></i> {{ i18n.ts._role.new }}</MkButton>
			<div class="_gaps_s">
				<MkFoldableSection>
					<template #header>{{ i18n.ts._role.manualRoles }}</template>
					<MkResult v-if="manualRoles.length === 0" type="empty"/>
					<div v-else class="_gaps_s">
						<MkRolePreview v-for="role in manualRoles" :key="role.id" :role="role" :forModeration="true"/>
					</div>
				</MkFoldableSection>
				<MkFoldableSection>
					<template #header>{{ i18n.ts._role.conditionalRoles }}</template>
					<MkResult v-if="conditionalRoles.length === 0" type="empty"/>
					<div v-else class="_gaps_s">
						<MkRolePreview v-for="role in conditionalRoles" :key="role.id" :role="role" :forModeration="true"/>
					</div>
				</MkFoldableSection>
			</div>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, reactive, ref } from 'vue';
import MkInput from '@/components/form/MkInput.vue';
import MkFolder from '@/components/layout/MkFolder.vue';
import MkButton from '@/components/form/MkButton.vue';
import MkRolePreview from '@/features/role/components/MkRolePreview.vue';
import XPolicyEditor from './policy-editor/index.vue';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';
import { definePage } from '@/page.js';
import { instance, fetchInstance } from '@/instance.js';
import MkFoldableSection from '@/components/layout/MkFoldableSection.vue';
import { useRouter } from '@/composables/useRouter.js';
import { deepClone } from '@/utility/clone.js';

const router = useRouter();
const baseRoleQ = ref('');

const roles = await misskeyApi('admin/roles/list');
const manualRoles = roles.filter(role => role.target === 'manual');
const conditionalRoles = roles.filter(role => role.target === 'conditional');

const policies = reactive(deepClone(instance.policies));

async function updateBaseRole() {
	await os.apiWithDialog('admin/roles/update-default-policies', {
		policies,
	});
	fetchInstance(true);
}

function create() {
	router.push('/admin/roles/new');
}

const headerActions = computed(() => []);

const headerTabs = computed(() => []);

definePage(() => ({
	title: i18n.ts.roles,
	icon: 'ti ti-badges',
}));
</script>
