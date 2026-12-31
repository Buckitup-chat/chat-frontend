// The owner's alerts on the servers this app knows (chat repo:
// pq_recovery_services § Notifications): the subscriptions each server keeps
// for the owner's wallet, and the alerts of live rounds the servers read from
// the chain, beside this app's own reading of it (recoveryRounds.store).
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { transport } from '@/lib/data/transport';
import { AlertsError, listSubscriptions, readAlerts, subscribeAccount, subscribeWebhook, telegramLink, unsubscribe } from '@/lib/recovery/alerts';
import { alertBaseOf, isCatchingUp, knownServers, serverOriginOf, troubleOf } from '@/lib/recovery/alertServers';
import { maybeRecoveryDeployment } from '@/lib/recovery/deployments';
import { ownerKeyOf } from '@/lib/recovery/evmSign';
import { coveredByChain, mergeAlerts, readAlert, roundsOf, seenByOwner } from '@/lib/recovery/liveAlerts';
import { NODES_SLOT, useRecoveryBackupStore } from '@/store/recoveryBackup.store';
import { useRecoveryRoundsStore } from '@/store/recoveryRounds.store';
import { userPQStore } from '@/store/userPQ.store';

export const ALERT_SERVERS_SLOT = 'recovery_alert_servers';
/** While the app is open; and while the alerts' screen is. */
const POLL_MS = 5 * 60_000;
const SCREEN_POLL_MS = 60_000;
/** A return to the foreground this soon after a reading does not read again. */
const VISIBLE_GAP_MS = 30_000;
const seenKey = (owner) => `buckitup:recovery-seen:${owner}`;
const shownNow = () => typeof document === 'undefined' || document.visibilityState === 'visible';
const nowSec = () => Math.floor(Date.now() / 1000);

/** Another account is open: what was asked for the last one is dropped. */
class AccountChanged extends Error {}

export const useRecoveryAlertsStore = defineStore('recoveryAlerts', () => {
	const $userPQ = userPQStore();
	const $backup = useRecoveryBackupStore();
	const $rounds = useRecoveryRoundsStore();
	const deployment = maybeRecoveryDeployment();
	const em = () => EncryptionManagerPQ.getInstance();

	/** Runs `fn(key)` with the wallet key of the account open now; throws once another one is. The key is in the open vault: nothing asks the owner. */
	const asOwner = async (fn) => {
		const owner = $userPQ.currentUserHash;
		const alive = () => {
			if (!owner || $userPQ.currentUserHash !== owner) throw new AccountChanged('Another account is open now.');
		};
		alive();
		const key = await ownerKeyOf(em());
		alive();
		const out = await fn(key, owner);
		alive();
		return out;
	};

	// --- The servers ---------------------------------------------------------

	const nodeUrls = ref([]);
	const added = ref([]);
	const servers = computed(() => knownServers({
		apiBase: typeof ELECTRIC_API_URL !== 'undefined' ? ELECTRIC_API_URL : '/api',
		page: location.origin,
		nodeUrls: nodeUrls.value,
		added: added.value,
	}));
	const readServers = () => asOwner(async (_key, owner) => {
		const [nodes, alerts] = await Promise.all([em().loadSlotJson(NODES_SLOT), em().loadSlotJson(ALERT_SERVERS_SLOT)]);
		if ($userPQ.currentUserHash !== owner) return;
		nodeUrls.value = nodes?.urls ?? [];
		added.value = alerts?.origins ?? [];
	});
	const saveAdded = async (origins) => {
		const accepted = await em().patchSlotJson(ALERT_SERVERS_SLOT, { origins });
		added.value = accepted?.origins ?? origins;
	};

	// --- Subscriptions -------------------------------------------------------

	/** By server base: { list, trouble }; no entry until the server was asked. The last list stays while a server does not answer. */
	const subs = ref({});
	const setSubs = (base, entry) => (subs.value = { ...subs.value, [base]: entry });
	const readSubs = async (base) => {
		try {
			const list = await asOwner((key) => listSubscriptions(base, key));
			setSubs(base, { list, trouble: null });
			return list;
		} catch (e) {
			if (e instanceof AccountChanged) return null;
			console.warn(`[alerts] ${base} did not list the subscriptions:`, e);
			setSubs(base, { list: subs.value[base]?.list ?? null, trouble: troubleOf(e) });
			return null;
		}
	};

	/** What the backup's own notification service answered: null until it was asked, false when it did not answer. */
	const service = ref(null);
	const readService = async () => {
		if (!deployment?.relayerUrl) return void (service.value = []);
		const owner = $userPQ.currentUserHash;
		const list = await $backup.subscriptions({ refresh: true }).catch(() => false);
		if ($userPQ.currentUserHash === owner) service.value = list;
	};

	/** Asks every server again. */
	const refresh = async () => {
		await readServers().catch((e) => console.warn('[alerts] the saved servers could not be read:', e));
		await Promise.all([readService(), ...servers.value.map((s) => readSubs(s.base))]);
	};

	/** How many places send the owner's alerts; a server that did not answer now counts by its last list. */
	const senders = computed(() => servers.value.filter((s) => subs.value[s.base]?.list?.length).length + (service.value ? Number(service.value.length > 0) : 0));
	/**
	 * Whether anyone alerts the owner while they are offline: 'covered',
	 * 'none', 'unknown' when no subscription was found but some server did not
	 * say, or null while they are being asked.
	 */
	const coverage = computed(() => {
		if (senders.value) return 'covered';
		const asked = servers.value.map((s) => subs.value[s.base]);
		if (service.value === null || asked.some((a) => !a)) return null;
		// A server without notifications sends nothing: that is an answer
		return service.value === false || asked.some((a) => a.trouble && a.trouble !== 'not_a_server') ? 'unknown' : 'none';
	});

	const addWebhook = async (base, url) => {
		const { secret } = await asOwner((key) => subscribeWebhook(base, key, url));
		await readSubs(base);
		return secret;
	};
	/**
	 * Messages from the server's KeyWitnessBot, for the server this app syncs
	 * with only: a challenge names no server, so one signed for another server
	 * could be used by it here.
	 */
	const addAccount = async (base) => {
		if (!servers.value.some((s) => s.home && s.base === base)) throw new Error('Only the server this app syncs with can send these.');
		await asOwner(async (key, owner) => {
			const auth = await transport.prove((message) => em().signChallenge(message));
			if ($userPQ.currentUserHash !== owner) throw new AccountChanged();
			return subscribeAccount(base, key, owner, auth);
		});
		await readSubs(base);
	};
	const buyTelegramLink = (base) => asOwner((key) => telegramLink(base, key));
	const remove = async (base, id) => {
		try {
			await asOwner((key) => unsubscribe(base, key, id));
		} catch (e) {
			// Gone already, from another device: what was wanted
			if (!(e instanceof AlertsError) || e.status !== 404) throw e;
		}
		await readSubs(base);
	};

	/** Adds the server the owner typed once it answers as one; resolves to why not, or null. */
	const addServer = async (typed) => {
		const origin = serverOriginOf(typed);
		if (!origin) return 'invalid';
		const base = alertBaseOf(origin);
		if (servers.value.some((s) => s.base === base)) return 'known';
		const list = await asOwner((key) => listSubscriptions(base, key)).catch((e) => {
			if (e instanceof AccountChanged) throw e;
			return troubleOf(e);
		});
		if (typeof list === 'string') return list;
		await saveAdded([...new Set([...added.value, origin])]);
		setSubs(base, { list, trouble: null });
		return null;
	};
	const forgetServer = (base) => saveAdded(added.value.filter((origin) => alertBaseOf(origin) !== base));

	// --- Alerts in the app -----------------------------------------------------

	const alerts = ref([]);
	/** Whether the servers could say which rounds are live at the last reading: 'answered', 'catching_up', 'silent', or null before it. */
	const reading = ref(null);
	const seen = ref([]);
	const now = ref(nowSec());

	const readOnce = async () => {
		const answers = await asOwner((key) => Promise.all(servers.value.map((s) => readAlerts(s.base, key).catch((e) => e))));
		const told = answers.filter(Array.isArray);
		now.value = nowSec();
		// A server that did not answer says nothing against the others; when none did, the last answer stands
		if (told.length) alerts.value = mergeAlerts(told.map((rows) => rows.map((row) => readAlert(row, deployment)).filter(Boolean)));
		reading.value = told.length ? 'answered' : answers.some(isCatchingUp) ? 'catching_up' : 'silent';
	};
	let lastReadAt = 0;
	let polling = null;
	/** The reading of the account's saved servers, made once. */
	let serversRead = null;
	/** Reads the live rounds from every server; calls made while one runs share it. */
	const poll = () => {
		if (!deployment || !$userPQ.currentUserHash) return Promise.resolve();
		if (polling) return polling;
		lastReadAt = Date.now();
		const mine = (serversRead ??= readServers().catch((e) => {
			serversRead = null;
			throw e;
		}))
			.catch((e) => console.warn('[alerts] the saved servers could not be read:', e))
			.then(readOnce)
			.catch((e) => {
				if (!(e instanceof AccountChanged)) console.warn('[alerts] the live rounds could not be read:', e);
			})
			.finally(() => {
				if (polling === mine) polling = null;
			});
		polling = mine;
		return mine;
	};

	const chainView = computed(() => ({ answered: $rounds.answered, alert: $rounds.alert }));
	/** The rounds the servers report as live, once each, except those the chain says are over. */
	const live = computed(() => roundsOf(alerts.value, now.value)
		.filter((r) => $rounds.answered?.toLowerCase() !== r.secretId || $rounds.alert?.round === r.round));
	/** What to warn about over every screen: this app's own reading of the chain, and what only the servers know. */
	const banners = computed(() => {
		const fromServers = roundsOf(alerts.value, now.value).filter((r) => !coveredByChain(r, chainView.value) && !seenByOwner(r, seen.value, $rounds.ack ?? {}));
		const own = $rounds.shown;
		// A server that knows more about the same secret than a chain gone silent
		return own && !fromServers.some((r) => r.secretId === own.secretId.toLowerCase()) ? [own, ...fromServers] : fromServers;
	});

	const acknowledge = (alert) => {
		if (!alert.eventId) return $rounds.acknowledge(alert);
		seen.value = [...seen.value, alert.eventId];
		localStorage.setItem(seenKey($userPQ.currentUserHash), JSON.stringify(seen.value));
	};
	const stop = async (alert) => {
		await $rounds.stop(alert);
		await poll();
	};

	// Read once when an account opens, whatever this device knows of its backup;
	// then while there is a backup or a live round to watch, and while the alerts' screen is open.
	let screens = 0;
	let timer = null;
	const wanted = () => screens > 0 || !!$rounds.watched || alerts.value.length > 0;
	const schedule = () => {
		clearInterval(timer);
		timer = wanted() ? setInterval(() => shownNow() && poll(), screens ? SCREEN_POLL_MS : POLL_MS) : null;
	};
	const onVisible = () => {
		if (wanted() && shownNow() && Date.now() - lastReadAt >= VISIBLE_GAP_MS) poll();
	};
	if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
	const openScreen = () => {
		screens += 1;
		schedule();
		return Promise.all([refresh(), poll()]);
	};
	const closeScreen = () => {
		screens = Math.max(0, screens - 1);
		schedule();
	};

	watch(() => $userPQ.currentUserHash, (owner) => {
		nodeUrls.value = [];
		added.value = [];
		serversRead = null;
		subs.value = {};
		service.value = null;
		alerts.value = [];
		reading.value = null;
		polling = null;
		try {
			seen.value = JSON.parse(localStorage.getItem(seenKey(owner)) ?? '[]');
		} catch {
			seen.value = [];
		}
		poll();
	}, { immediate: true });
	watch(() => !!$rounds.watched || alerts.value.length > 0, schedule, { immediate: true });

	return {
		servers, subs, senders, coverage, reading, live, banners,
		refresh, readSubs, addWebhook, addAccount, buyTelegramLink, remove, addServer, forgetServer,
		poll, acknowledge, stop, openScreen, closeScreen,
	};
});
