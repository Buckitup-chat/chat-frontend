// Which list the menu shows for a route, and which tab is lit.
//
// Contacts, Server, Rooms and Account are tabs. Notes is reached from Account.
// A dialog or a profile belongs to no list:
// it keeps the one it was opened from, so Back and the lit tab lead back to
// where the person came from (Contacts when the page was opened directly).

export type MenuSection = 'contacts' | 'users' | 'rooms' | 'notes' | 'account';
export type MenuTab = 'contacts' | 'server' | 'rooms' | 'account';

const PEOPLE_LISTS: readonly MenuSection[] = ['contacts', 'users'];

export function sectionOf(routeName: string | null | undefined, lastList: MenuSection | null): MenuSection | null {
	if (!routeName) return null;
	if (routeName === 'notes' || routeName.startsWith('note')) return 'notes';
	if (routeName === 'contacts') return 'contacts';
	if (routeName === 'users') return 'users';
	if (routeName === 'chat' || routeName === 'contact') return lastList && PEOPLE_LISTS.includes(lastList) ? lastList : 'contacts';
	if (routeName.includes('room')) return 'rooms';
	if (routeName.includes('account') || routeName.includes('backup')) return 'account';
	return null;
}

export function tabOf(section: MenuSection | null): MenuTab | null {
	switch (section) {
		case 'contacts': return 'contacts';
		case 'users': return 'server';
		case 'rooms': return 'rooms';
		// Notes is opened from Account.
		case 'notes':
		case 'account': return 'account';
		default: return null;
	}
}
