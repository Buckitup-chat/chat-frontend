/** Lets the page handle input; a message, unlike a chain of timers, is not throttled in a hidden tab. */
export const yieldToPage = (): Promise<void> =>
	new Promise((resolve) => {
		const { port1, port2 } = new MessageChannel();
		port1.onmessage = () => {
			port1.close();
			resolve();
		};
		port2.postMessage(null);
	});
