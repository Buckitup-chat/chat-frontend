// The `$overDetached` insert guard (the SDK's OVER_DETACHED, written by
// keyringRestorePatch): a restored keyring entry may replace a detach only
// while the base still holds that very tombstone and no live entry.
import { describe, expect, it } from 'vitest';
import { mergeJsonPatch, stripPatchDirectives } from '@/lib/data/storageIntent';

const entry = { label: 'Bob' };
const restore = (detachedAt: number) => ({
	$keyed: ['entries'],
	entries: { bob: entry },
	$insertOnly: { entries: { bob: { $overDetached: String(detachedAt) } } },
});
const applied = (base: Record<string, unknown>, patch: Record<string, unknown>) =>
	stripPatchDirectives(mergeJsonPatch(base, patch)) as { entries?: Record<string, unknown>; detached?: Record<string, unknown> };

describe('a restore guarded by $overDetached', () => {
	it('writes over the detach it was planned against, and leaves the tombstone as it was', () => {
		const base = { entries: { bob: null }, detached: { bob: { detached_at: 1000 } } };
		const merged = applied(base, restore(1000));
		expect(merged.entries?.bob).toEqual(entry);
		expect(merged.detached?.bob).toEqual({ detached_at: 1000 });
	});

	it('writes nothing once the account was detached again since', () => {
		const base = { entries: { bob: null }, detached: { bob: { detached_at: 2000 } } };
		expect(applied(base, restore(1000)).entries?.bob ?? null).toBeNull();
	});

	it('writes nothing over a live entry, nor where no tombstone stands', () => {
		const live = { entries: { bob: { label: 'Bob, newer' } }, detached: { bob: { detached_at: 1000 } } };
		expect(applied(live, restore(1000)).entries?.bob).toEqual({ label: 'Bob, newer' });
		expect(applied({ entries: { bob: null } }, restore(1000)).entries?.bob ?? null).toBeNull();
	});
});
