import { getUserStorageCollection } from './collections';
import { settled } from './shapeLink';
import type { UserStorageRow } from '@buckitup/pq-client/types';

/**
 * Server state for one slot. `absent` and `unavailable` are deliberately
 * distinct: only `absent` proves an insert is the right mutation.
 * A tombstone counts as `found` — the logical PK exists, so writes remain
 * updates.
 */
export type ServerLookup =
	| { state: 'found'; row: UserStorageRow }
	| { state: 'absent' }
	| { state: 'unavailable'; error: unknown };

export const tsOf = (row?: UserStorageRow | null): number => Number(row?.owner_timestamp || 0);

export const entityKeyFor = (userHash: string, uuid: string): string => `${userHash}|${uuid}`;

/** Where this device keeps its own copy of a slot it wrote (userStorage.ts). */
export const localSlotKey = (userHash: string, uuid: string): string => `us|${userHash}|${uuid}`;

export async function getServerState(userHash: string, uuid: string): Promise<ServerLookup> {
	const coll = getUserStorageCollection(userHash);
	try {
		await coll.preload();
	} catch (error) {
		return { state: 'unavailable', error };
	}
	const row = coll.get(`${userHash}|${uuid}`) as UserStorageRow | undefined;
	if (!row) return { state: 'absent' };
	// Tombstones included on purpose: the row exists, so a write is an update
	return { state: 'found', row };
}

export function getHeldServerRow(userHash: string, uuid: string): UserStorageRow | null {
	return (getUserStorageCollection(userHash).get(entityKeyFor(userHash, uuid)) as UserStorageRow | undefined) ?? null;
}

/**
 * getLiveServerState, waiting at most `ms` for the shape to go live: a shape
 * that stays connecting is `unavailable`, never waited on without end.
 */
export async function getLiveServerStateWithin(userHash: string, uuid: string, ms: number): Promise<ServerLookup> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<ServerLookup>((resolve) => {
		timer = setTimeout(() => resolve({ state: 'unavailable', error: new Error(`the user-storage shape did not go live within ${ms} ms`) }), ms);
	});
	return Promise.race([getLiveServerState(userHash, uuid), late]).finally(() => clearTimeout(timer));
}

export async function getLiveServerState(userHash: string, uuid: string): Promise<ServerLookup> {
	const coll = getUserStorageCollection(userHash);
	const shape = await settled(coll as unknown as Parameters<typeof settled>[0]);
	if (shape.state !== 'live') return { state: 'unavailable', error: shape.error };
	const row = coll.get(entityKeyFor(userHash, uuid)) as UserStorageRow | undefined;
	return row ? { state: 'found', row } : { state: 'absent' };
}
