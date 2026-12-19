// Adding someone to contacts (userPQ.saveContact), the one way the profile,
// the Server list and a non-contact's dialog do it. Adding is not meeting in
// person: the contact is saved unconfirmed, and only the QR handshake
// (userPQ.confirmContact) marks it as met.
import { inject, ref } from 'vue';
import { userPQStore } from '@/store/userPQ.store';

type Swal = { fire: (options: Record<string, unknown>) => Promise<unknown> };
interface ContactStore {
	contacts: { user_hash: string }[];
	saveContact: (userHash: string, data: Record<string, unknown>) => Promise<false | { status?: string }>;
}

export function useAddContact() {
	const $userPQ = userPQStore() as unknown as ContactStore;
	const $swal = inject<Swal | null>('$swal', null);
	const adding = ref<string | null>(null);

	const isContact = (userHash: string | null | undefined) => !!userHash && $userPQ.contacts.some((c) => c.user_hash === userHash);

	/** Saves `userHash` as a contact under `name`; false when it was not saved (already one, another add running, or refused). */
	const addContact = async (userHash: string, name: string): Promise<boolean> => {
		if (!userHash || adding.value || isContact(userHash)) return false;
		adding.value = userHash;
		try {
			const saved = await $userPQ.saveContact(userHash, { name: name || '', notes: '', hidden: false });
			if (!saved) return false;
			void $swal?.fire({
				icon: 'success',
				title: saved.status && saved.status !== 'synced' ? 'Added to contacts on this device' : 'Added to contacts',
				timer: 2000,
				showConfirmButton: false,
			});
			return true;
		} catch (e) {
			void $swal?.fire({ icon: 'error', title: 'Could not add the contact', text: (e as Error)?.message ?? String(e) });
			return false;
		} finally {
			adding.value = null;
		}
	};

	return { adding, isContact, addContact };
}
