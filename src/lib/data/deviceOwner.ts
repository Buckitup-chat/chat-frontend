// The device's identity and its owner (chat repo, pq_access_gating § Bootstrap
// and Owner). The owner is whoever first ingests their card here over HTTP
// (OwnerBootstrap; the user sandbox, a development tool, can register one
// too); a card that arrives by peer sync makes no one the owner.
// A device's peer sync waits for an owner (PeerSyncDecider); a host server's
// starts without one, and stays ownerless until someone's card is ingested
// over HTTP there.
import { api } from '@/api/client';
import { unanswered } from './transport';

const USER_HASH = /^u_[0-9a-f]{128}$/;
const DEVICE_ID = /^[^.\s]+$/;

export interface DeviceIdentity {
	deviceId: string;
	adminHash: string | null;
	/** The bot that sends this server's recovery alerts (KeyWitnessBot), or null when it names none. */
	witnessHash: string | null;
}

export type DeviceIdentityRead =
	| { kind: 'identity'; identity: DeviceIdentity }
	/** No answer at all: a fact about the connection, not about the device. */
	| { kind: 'no-answer'; error: unknown }
	/** The server answered, but not with a device identity. */
	| { kind: 'failed'; error: unknown };

export async function readDeviceIdentity(): Promise<DeviceIdentityRead> {
	let body: unknown;
	try {
		body = await api.getDeviceIdentity();
	} catch (error) {
		return { kind: unanswered(error) ? 'no-answer' : 'failed', error };
	}
	const identity = parseDeviceIdentity(body);
	return identity ? { kind: 'identity', identity } : { kind: 'failed', error: new Error('the answer is not a device identity') };
}

/** The device identity in a /device_identity answer, or null for one that is not. */
function parseDeviceIdentity(body: unknown): DeviceIdentity | null {
	if (!body || typeof body !== 'object') return null;
	const { device_id: deviceId, admin, key_witness_bot: witness } = body as { device_id?: unknown; admin?: { user_hash?: unknown } | null; key_witness_bot?: { user_hash?: unknown } | null };
	if (typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId)) return null;
	const witnessHash = typeof witness?.user_hash === 'string' && USER_HASH.test(witness.user_hash) ? witness.user_hash : null;
	if (admin === null || admin === undefined) return { deviceId, adminHash: null, witnessHash };
	const adminHash = admin.user_hash;
	if (typeof adminHash !== 'string' || !USER_HASH.test(adminHash)) return null;
	return { deviceId, adminHash, witnessHash };
}
