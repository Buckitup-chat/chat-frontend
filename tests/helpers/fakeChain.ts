// The recovery contract's reads, as a screen's tests set them: silent until a
// test makes it answer.
import { RoundState } from 'backitup-secret-recovery-sdk/lib/types';
import { ZeroAddress } from 'ethers';

export interface FakeSecret { owner: string; round: number; state: RoundState; revoked?: boolean; recipient?: string }

const EXECUTE_AFTER = 4_000_000_000n;

const fresh = {
	silent: true,
	secrets: new Map<string, FakeSecret>(),
	/** The secrets asked about, one entry per read. */
	asked: [] as string[],
	/** Held open, the reads answer once it resolves, with the state they were asked in. */
	gate: null as Promise<void> | null,
	reset() {
		this.silent = true;
		this.secrets.clear();
		this.asked = [];
		this.gate = null;
	},
};
// An app the harness starts has its own modules: they share the chain
const G = globalThis as { fakeRecoveryChain?: typeof fresh };
export const chain = (G.fakeRecoveryChain ??= fresh);

const read = async <T>(id: string, answer: (s: FakeSecret | undefined) => T): Promise<T> => {
	chain.asked.push(id);
	if (chain.silent) {
		// Here, not at the top: this module is part of the mock of that one
		const { ChainUnavailableError } = await import('@/lib/recovery/chain');
		throw new ChainUnavailableError('the chain did not answer: test');
	}
	const found = chain.secrets.get(id);
	const told = answer(found && { ...found });
	if (chain.gate) await chain.gate;
	return told;
};

export class FakeChain {
	readSecret = (id: string) => read(id, (s) => s ? {
		owner: s.owner, revoked: !!s.revoked, recoveryRound: BigInt(s.round), executeAfter: EXECUTE_AFTER, recoveryWindow: 3600n, recoveryRecipient: s.recipient ?? ZeroAddress,
	} : null);
	roundState = (id: string) => read(id, (s) => s?.state ?? RoundState.None);
}
