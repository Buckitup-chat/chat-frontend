import { onMounted, ref } from 'vue';
import { readDeviceIdentity } from '@/lib/data/deviceOwner';

/** The answer does not change while the server keeps its database; asked again only until it is there. */
let known: string | null = null;

/**
 * The `user_hash` of the bot this server sends recovery alerts with, null
 * while it is not known. A dialog is the server's alerts by this hash alone:
 * anyone can publish a card named `KeyWitnessBot_<anything>` (chat repo:
 * pq_recovery_services § KeyWitnessBot).
 */
export function useServerWitness() {
	const witness = ref(known);
	onMounted(async () => {
		const device = await readDeviceIdentity();
		if (device.kind === 'identity') witness.value = known = device.identity.witnessHash;
	});
	return witness;
}
