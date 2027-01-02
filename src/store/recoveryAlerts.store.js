// The owner's alerts on the servers this app knows (chat repo:
// pq_recovery_services § Notifications): the subscriptions each server keeps
// for the owner's wallet, and the alerts of live rounds the servers read from
// the chain, beside this app's own reading of it (recoveryRounds.store).
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { transport } from '@/lib/data/transport';
import { AlertsError, listSubscriptions, readAlerts, subscribeAccount, subscribeWebhook, telegramLink, unsubscribe } from '@/lib/recovery/alerts';
import { alertBaseOf, isCatchingUp, knownServers, mayPass, serverOriginOf, troubleOf } from '@/lib/recovery/alertServers';
import { claimChecks, withinTime } from '@/lib/recovery/claimChecks';
import { maybeRecoveryDeployment } from '@/lib/recovery/deployments';
import { ownerKeyOf } from '@/lib/recovery/evmSign';
import { coveredByChain, mergeAlerts, namedRound, newerThanChain, readAnswer, roundsOf, seenByOwner, withinLimit } from '@/lib/recovery/liveAlerts';
import { acknowledged } from '@/lib/recovery/rounds';
import { NODES_SLOT, useRecoveryBackupStore } from '@/store/recoveryBackup.store';
import { useRecoveryRoundsStore } from '@/store/recoveryRounds.store';
import { userPQStore } from '@/store/userPQ.store';

export const ALERT_SERVERS_SLOT = 'recovery_alert_servers';
/** While the app is open; and while the alerts' screen is. */
const POLL_MS = 5 * 60_000;
const SCREEN_POLL_MS = 60_000;
/** A return to the foreground this soon after a reading does not read again. */
const VISIBLE_GAP_MS = 30_000;
/** How long a reading waits for the chain's word on a round. */
const CHAIN_WAIT_MS = 15_000;
/** The secrets one server can have checked on the chain per reading. */
const MAX_SECRETS = 20;
/** After "Stop it", while the chain still shows the round. */
const STOP_CHECK_MS = 15_000;
const STOP_CHECKS = 8;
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
	/** Counts this tab's own writes of the added servers: a reading begun before one is older than it. */
	let writes = 0;
	/** A slot that gives null is unwritten or cannot be read now, which look the same: what is known stays. */
	const readServers = () => asOwner(async (_key, owner) => {
		const before = writes;
		const [nodes, alerts] = await Promise.all([em().loadSlotJson(NODES_SLOT), em().loadSlotJson(ALERT_SERVERS_SLOT)]);
		if ($userPQ.currentUserHash !== owner) return;
		if (nodes) nodeUrls.value = nodes.urls ?? [];
		if (alerts && writes === before) added.value = Object.keys(alerts.servers ?? {});
	});
	/** Writes the one server that changes (`entry` null takes it off): another device may have changed the others. */
	const saveAdded = async (origin, entry) => {
		const accepted = await em().patchSlotJson(ALERT_SERVERS_SLOT, { $keyed: ['servers'], servers: { [origin]: entry } });
		writes += 1;
		added.value = Object.keys(accepted.servers ?? {});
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

	/** Resolves to { id, secret }: the server shows the secret this once. */
	const addWebhook = async (base, url) => {
		const made = await asOwner((key) => subscribeWebhook(base, key, url));
		await readSubs(base);
		return made;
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
		await saveAdded(origin, {});
		setSubs(base, { list, trouble: null });
		return null;
	};
	const forgetServer = async (base) => {
		const origin = added.value.find((o) => alertBaseOf(o) === base);
		if (origin) await saveAdded(origin, null);
	};

	// --- Alerts in the app -----------------------------------------------------

	/** By server base: the live rounds in its last answer. A server that does not answer takes nothing back. */
	const told = ref({});
	watch(servers, (list) => {
		const kept = Object.entries(told.value).filter(([base]) => list.some((s) => s.base === base));
		if (kept.length !== Object.keys(told.value).length) told.value = Object.fromEntries(kept);
	});
	const alerts = computed(() => mergeAlerts(Object.values(told.value)));
	/** Whether the servers could say which rounds are live at the last reading: 'answered', 'catching_up', 'silent', or null before it. */
	const reading = ref(null);
	/** Whether some server failed at the last reading in a way that may pass. */
	const unsettled = ref(false);
	const seen = ref([]);
	const now = ref(nowSec());
	/** The rounds the servers report, one per secret. */
	const claims = computed(() => roundsOf(alerts.value, now.value));
	const isWatched = (secretId) => $rounds.watched?.toLowerCase() === secretId;
	/** The chain's word on reported secrets other than the watched one. */
	const checks = claimChecks($rounds.readRound, CHAIN_WAIT_MS);

	const readAnswerOf = (base, rows) => {
		const all = readAnswer(rows, deployment);
		const kept = withinLimit(all, MAX_SECRETS, $rounds.watched);
		if (kept.length < all.length) console.warn(`[alerts] ${base} reports rounds on more than ${MAX_SECRETS} secrets: the rest is not shown.`);
		return kept;
	};
	/** Asks the chain about what the servers report: the watched secret where they know more than its last check, and every other one. */
	const checkClaims = async () => {
		const own = claims.value.find((r) => isWatched(r.secretId));
		await Promise.all([
			own && newerThanChain(own, $rounds.alert) && withinTime(CHAIN_WAIT_MS, $rounds.check({ fresh: true })).catch((e) => console.warn('[alerts] the chain did not answer:', e)),
			checks.checkAll(claims.value.map((r) => r.secretId).filter((id) => !isWatched(id))),
		]);
	};
	const readOnce = async () => {
		const asked = servers.value.map((s) => s.base);
		const answers = await asOwner((key) => Promise.all(asked.map((base) => readAlerts(base, key).catch((e) => e))));
		now.value = nowSec();
		const fresh = asked.flatMap((base, i) => (Array.isArray(answers[i]) ? [[base, readAnswerOf(base, answers[i])]] : []));
		// A server taken off the list while it was asked says nothing any more
		const listed = fresh.filter(([base]) => servers.value.some((s) => s.base === base));
		if (listed.length) told.value = { ...told.value, ...Object.fromEntries(listed) };
		const failures = answers.filter((a) => !Array.isArray(a));
		unsettled.value = failures.some(mayPass);
		const owner = $userPQ.currentUserHash;
		await checkClaims();
		// Said only now: until the chain has told, "no one" could be wrong
		if ($userPQ.currentUserHash === owner) reading.value = fresh.length ? 'answered' : failures.some(isCatchingUp) ? 'catching_up' : 'silent';
	};
	let lastReadAt = 0;
	let polling = null;
	/**
	 * Reads the live rounds from every server; calls made while one runs share
	 * it. With `fresh`, a reading already in flight is followed by a new one.
	 */
	const poll = ({ fresh = false } = {}) => {
		const owner = $userPQ.currentUserHash;
		if (!deployment || !owner) return Promise.resolve();
		if (polling && !fresh) return polling;
		lastReadAt = Date.now();
		const mine = (polling ?? Promise.resolve())
			.then(async () => {
				if ($userPQ.currentUserHash !== owner) return;
				await readServers().catch((e) => console.warn('[alerts] the saved servers could not be read:', e));
				if ($userPQ.currentUserHash === owner) await readOnce();
			})
			.catch((e) => {
				if (!(e instanceof AccountChanged)) console.warn('[alerts] the live rounds could not be read:', e);
			})
			.finally(() => {
				if (polling === mine) polling = null;
			});
		polling = mine;
		return mine;
	};

	/** What a server's `claim` is worth: the chain's word on a secret this device does not watch, or the claim itself while the chain is silent. */
	const believed = (claim) => {
		if (isWatched(claim.secretId)) return [claim];
		const verdict = checks.verdictOn(claim.secretId);
		if (verdict === 'silent') return [claim];
		return verdict ? [namedRound(verdict, deployment)] : [];
	};
	/** Every live round once: this app's own reading of the chain, and what only the servers know. */
	const live = computed(() => {
		const chain = { answered: $rounds.answered, alert: $rounds.alert };
		const news = claims.value.flatMap(believed).filter((r) => !coveredByChain(r, chain));
		// A server that knows more about the same secret than a chain gone silent
		if (!chain.alert || news.some((r) => r.secretId === chain.alert.secretId.toLowerCase())) return news;
		return [namedRound(chain.alert, deployment), ...news];
	});
	/** What to warn about over every screen: the live rounds the owner did not say are theirs. */
	const banners = computed(() => live.value.filter((r) =>
		(r.recipient ? !acknowledged(r, $rounds.ack ?? {}) : !seenByOwner(r, seen.value, $rounds.ack ?? {}))));

	/** "This is me", however the round was learned of: the event, and the round for the chain's own view of it. */
	const acknowledge = (alert) => {
		seen.value = [...new Set([...seen.value, alert.eventId])];
		localStorage.setItem(seenKey($userPQ.currentUserHash), JSON.stringify(seen.value));
		$rounds.acknowledge(alert);
	};

	/** Asks the chain whether the round on `secretId` is over; false too when it does not answer. */
	const isOver = async (secretId) => {
		const id = secretId.toLowerCase();
		if (!isWatched(id)) {
			await checks.check(id);
			return checks.verdictOn(id) === null;
		}
		await withinTime(CHAIN_WAIT_MS, $rounds.check({ fresh: true })).catch(() => undefined);
		return $rounds.answered?.toLowerCase() === id && !$rounds.alert;
	};
	/** Looks for the end of a cancelled round: the free service may answer before its transaction is mined, and it can still fail. */
	const awaitEnd = async (secretId, owner) => {
		for (let i = 0; i < STOP_CHECKS; i++) {
			await new Promise((resolve) => setTimeout(resolve, STOP_CHECK_MS));
			if ($userPQ.currentUserHash !== owner || (await isOver(secretId))) return;
		}
	};
	const stop = async (alert) => {
		const owner = $userPQ.currentUserHash;
		await $rounds.stop(alert);
		if ($userPQ.currentUserHash !== owner) return;
		if (!(await isOver(alert.secretId))) awaitEnd(alert.secretId, owner);
		await poll({ fresh: true });
	};

	// Read once when an account opens, whatever this device knows of its backup;
	// then while there is a backup or a live round to watch, or a server that
	// could not tell yet, and while the alerts' screen is open.
	let screens = 0;
	let timer = null;
	const worthPolling = computed(() => !!$rounds.watched || alerts.value.length > 0 || unsettled.value);
	const wanted = () => screens > 0 || worthPolling.value;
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
		subs.value = {};
		service.value = null;
		told.value = {};
		checks.reset();
		reading.value = null;
		unsettled.value = false;
		polling = null;
		try {
			seen.value = JSON.parse(localStorage.getItem(seenKey(owner)) ?? '[]');
		} catch {
			seen.value = [];
		}
		poll();
	}, { immediate: true });
	watch(worthPolling, schedule, { immediate: true });

	return {
		servers, subs, senders, coverage, reading, live, banners,
		refresh, readSubs, addWebhook, addAccount, buyTelegramLink, remove, addServer, forgetServer,
		poll, acknowledge, stop, openScreen, closeScreen,
	};
});
