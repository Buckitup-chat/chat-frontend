// @vitest-environment jsdom
// Which account is the server's alert bot is the server's word, by its hash.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

const HASH = `u_${'b0'.repeat(64)}`;
const answer = vi.fn(async () => Response.json({}));
const read = async () => {
	const { useServerWitness } = await import('@/composables/useServerWitness');
	let witness: any;
	const w = mount({ setup: () => ((witness = useServerWitness()), () => null) });
	await flushPromises();
	w.unmount();
	return witness.value;
};
beforeEach(() => {
	vi.resetModules();
	vi.stubGlobal('fetch', answer);
});
afterEach(() => vi.unstubAllGlobals());

it('is the hash device_identity names, kept for the next dialog while the server does not answer', async () => {
	answer.mockResolvedValueOnce(Response.json({ device_id: 'Server_x', admin: null, key_witness_bot: { user_hash: HASH } }));
	expect(await read()).toBe(HASH);
	answer.mockRejectedValueOnce(new TypeError('Failed to fetch'));
	expect(await read()).toBe(HASH);
});

it('is nobody on a server that names none', async () => {
	answer.mockResolvedValueOnce(Response.json({ device_id: 'Server_x', admin: null, key_witness_bot: { user_hash: 'KeyWitnessBot_x' } }));
	expect(await read()).toBeNull();
});
