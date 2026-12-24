// Which relay a device-link room is on (task-subaccounts-client.md § Device
// link across servers). A code may name the relay of the app that shows it;
// the app that reads it joins that one. The relay is only where the two meet:
// it is not where the transferred account lives, which travels inside the
// sealed payload as its own `server`.
import { isInviteOrigin } from '@buckitup/pq-client/deviceLink';

declare const API_URL: string | undefined;

/** The origin of this app's own relay, as an invite may name it. */
export const relayOrigin = (): string => {
	const base = typeof API_URL === 'string' && API_URL ? API_URL : (typeof location !== 'undefined' ? location.origin : '');
	const origin = new URL(base).origin;
	if (!isInviteOrigin(origin)) throw new Error('This app\'s server is not an HTTPS address, so it cannot be named in a code.');
	return origin;
};
