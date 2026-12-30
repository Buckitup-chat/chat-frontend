import { createRouter, createWebHistory } from 'vue-router';
import { userPQStore } from '@/store/userPQ.store';

const routes = [
	{
		path: '/',
		name: 'home',
		redirect: '/login',
	},

	{
		path: '/login',
		name: 'login',
		component: () => import('../views/auth/Page_Login.vue'),
		meta: { name: 'Login' },
	},

	{
		path: '/chats',
		redirect: { name: 'users' },
	},
	{
		path: '/chat/:address',
		name: 'chat',
		component: () => import('../views/chats/Page_Chat.vue'),
		meta: { auth: true, name: 'Chat' },
	},

	{
		path: '/notes',
		name: 'notes',
		component: () => import('../views/Page_Empty.vue'),
		meta: { auth: true, name: 'Notes' },
	},
	// A note of the account opens in the chat screen, written by its notes identity.
	{
		path: '/note/:noteId',
		name: 'note',
		component: () => import('../views/chats/Page_Chat.vue'),
		meta: { auth: true, name: 'Note' },
	},
	// A recovered note: its dialog, with no entry in the list — read and deleted only.
	{
		path: '/note/unnamed/:peerHash',
		name: 'note_unnamed',
		component: () => import('../views/chats/Page_Chat.vue'),
		meta: { auth: true, name: 'Unnamed note' },
	},

	{
		path: '/rooms',
		name: 'rooms',
		component: () => import('../views/rooms/Page_Room_Empty.vue'),
		meta: { auth: true, name: 'Rooms' },
	},
	{
		path: '/room/:roomId',
		name: 'room',
		component: () => import('../views/rooms/Page_Room.vue'),
		meta: { auth: true, name: 'Room' },
	},

	{
		path: '/contacts',
		name: 'contacts',
		component: () => import('../views/Page_Empty.vue'),
		meta: { auth: true, name: 'Contacts' },
	},
	{
		path: '/contact/:address',
		name: 'contact',
		component: () => import('../views/contacts/Page_Contact.vue'),
		meta: { auth: true, name: 'Contact' },
	},
	// Everyone on the connected server: the list lives in the menu (Menu_Users), the page beside it is empty.
	{
		path: '/users',
		name: 'users',
		component: () => import('../views/Page_Empty.vue'),
		meta: { auth: true, name: 'Server' },
	},
	{
		path: '/storage-api-client',
		name: 'storage_api_client',
		component: () => import('../views/storage/Page_Storage_Api.vue'),
		meta: { auth: true, name: 'Storage API Client' },
	},
	{
		path: '/account',
		name: 'account',
		meta: { auth: true, name: 'Account' },
		children: [
			{
				path: '',
				name: 'account_info',
				component: () => import('../views/account/Page_Account_Info.vue'),
				meta: { auth: true, name: 'Add Contact', sub: true },
			},
			{
				path: 'backups',
				name: 'account_backups',
				component: () => import('../views/backup/Page_Backup_Dashboard.vue'),
				meta: { auth: true, name: 'Backup Center', sub: true },
			},
			{
				path: 'admin',
				name: 'account_admin',
				component: () => import('../views/account/Page_Account_Admin.vue'),
				meta: { auth: true, name: 'Account Admin', sub: true },
			},

			{
				path: 'checkpoints',
				name: 'account_checkpoints',
				component: () => import('../views/account/Page_Account_Checkpoints.vue'),
				meta: { auth: true, name: 'Checkpoints', sub: true },
			},
			{
				path: 'notifications',
				name: 'account_notifications',
				component: () => import('../views/account/Page_Account_Notifications.vue'),
				meta: { auth: true, name: 'Account Notifications', sub: true },
			},
			{
				path: 'custodian',
				name: 'account_custodian',
				component: () => import('../views/account/Page_Account_Custodian.vue'),
				meta: { auth: true, name: 'Custodian node', sub: true },
			},
			{
				path: 'storage',
				name: 'account_storage',
				component: () => import('../views/account/Page_Account_Storage.vue'),
				meta: { auth: true, name: 'Storage on this device', sub: true },
			},
			{
				path: 'install',
				name: 'account_install',
				component: () => import('../views/account/Page_Account_Install.vue'),
				meta: { auth: true, name: 'Install app', sub: true },
			},
			{
				path: 'settings',
				name: 'account_settings',
				component: () => import('../views/account/Page_Account_Settings.vue'),
				meta: { auth: true, name: 'Account Settings', sub: true },
			},
		],
	},
	{
		path: '/:pathMatch(.*)*',
		redirect: '/',
	},
];

// Routes live under the build base, the scope of the service worker and of
// the installed app (src/lib/appBase.ts).
const router = createRouter({
	history: createWebHistory(import.meta.env.BASE_URL),
	routes,
});

router.beforeEach(async (to, from, next) => {
	const $userPQ = userPQStore();

	if (to.meta.auth) {
		if ($userPQ.currentUser) {
			next();
		} else {
			next({ name: 'login' });
		}
	} else {
		if (!$userPQ.currentUser) {
			next();
		} else {
			next({ name: 'account_info' });
		}
	}
});

// Dev-only hook for driving navigation from e2e tooling / browser console
if (import.meta.env.DEV) {
	window.__router = router;
}

export default router;
