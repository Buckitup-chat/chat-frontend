// What the chain says of secrets that only servers report a live round on. A
// server can make a round up, and a false alarm trains owners to ignore the
// real one (chat repo: pq_recovery_services § Only live rounds alert), so its
// word alone warns the owner only while the chain does not answer.
import { shallowRef } from 'vue';
import type { RoundAlert } from './rounds';

/** The live round the chain has on a secret of the owner, or null; 'silent' when the chain did not answer. */
export type Verdict = RoundAlert | null | 'silent';

/** `work`, given up after `ms`: a chain that never answers holds nothing up. */
export const withinTime = async <T>(ms: number, work: Promise<T>): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
	});
	try {
		return await Promise.race([work, late]);
	} finally {
		clearTimeout(timer);
	}
};

/** Verdicts per secret id, asked through `readRound`, which throws when the chain does not answer. */
export const claimChecks = (readRound: (secretId: string) => Promise<RoundAlert | null>, waitMs: number) => {
	const verdicts = shallowRef<ReadonlyMap<string, Verdict>>(new Map());
	/** The check that answered last per secret: an older one that ends later is dropped. */
	const answeredBy = new Map<string, number>();
	let turns = 0;
	let account = 0;

	/** Asks the chain about one secret again. */
	const check = async (secretId: string): Promise<void> => {
		const turn = ++turns;
		const opened = account;
		const verdict = await withinTime(waitMs, readRound(secretId)).catch((e): Verdict => {
			console.warn(`[alerts] the chain did not tell about ${secretId}:`, e);
			return 'silent';
		});
		if (opened !== account || turn < (answeredBy.get(secretId) ?? 0)) return;
		answeredBy.set(secretId, turn);
		verdicts.value = new Map(verdicts.value).set(secretId, verdict);
	};

	return {
		/** The verdict on a secret; undefined until its first check has ended. */
		verdictOn: (secretId: string): Verdict | undefined => verdicts.value.get(secretId),
		check,
		/** Asks about each of `secretIds`, and forgets the others. */
		checkAll: async (secretIds: readonly string[]): Promise<void> => {
			verdicts.value = new Map([...verdicts.value].filter(([id]) => secretIds.includes(id)));
			await Promise.all(secretIds.map(check));
		},
		/** Another account is open. */
		reset: (): void => {
			account += 1;
			answeredBy.clear();
			verdicts.value = new Map();
		},
	};
};
