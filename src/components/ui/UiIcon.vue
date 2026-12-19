<template>
	<!-- A 24-unit stroke icon of the identities design, drawn in the current text colour. -->
	<svg class="ui-icon" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"
		stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
		<component :is="shape.tag" v-for="(shape, index) in shapes" :key="index" v-bind="shape.attrs" />
	</svg>
</template>

<script setup lang="ts">
import { computed } from 'vue';

type Shape = { tag: 'path' | 'circle' | 'rect'; attrs: Record<string, string | number> };

const path = (d: string): Shape => ({ tag: 'path', attrs: { d } });
const circle = (cx: number, cy: number, r: number): Shape => ({ tag: 'circle', attrs: { cx, cy, r } });
const rect = (x: number, y: number, width: number, height: number, rx: number): Shape => ({ tag: 'rect', attrs: { x, y, width, height, rx } });

const ICONS = {
	contacts: [circle(9, 8, 3.5), path('M2.5 20a6.5 6.5 0 0 1 13 0'), path('M16 4.5a3.5 3.5 0 0 1 0 7'), path('M18 14.5a6.5 6.5 0 0 1 3.5 5.5')],
	server: [rect(4, 4, 16, 7, 2), rect(4, 13, 16, 7, 2), path('M8 7.5h.01M8 16.5h.01M12 7.5h4M12 16.5h4')],
	rooms: [path('M3 10a6 6 0 1 1 2.5 4.9L3 16l.9-2.6A6 6 0 0 1 3 10z'), path('M14.5 8.2A6 6 0 0 1 21 14a6 6 0 0 1-1 3.3l.9 2.7-2.6-.9A6 6 0 0 1 10 18')],
	account: [circle(12, 8, 4), path('M4 21a8 8 0 0 1 16 0')],
	chat: [path('M4 12a8 8 0 1 1 3.3 6.5L4 20l1.2-3.6A8 8 0 0 1 4 12z')],
	notes: [path('M6 3h9l3 3v15H6z'), path('M9 9h6M9 13h6M9 17h4')],
	back: [path('M19 12H5M11 6l-6 6 6 6')],
	chevronDown: [path('M6 9l6 6 6-6')],
	chevronRight: [path('M9 6l6 6-6 6')],
	search: [circle(11, 11, 7), path('M20 20l-4-4')],
	shield: [path('M12 3 5 6v5.5c0 4.3 3 7.8 7 9.5 4-1.7 7-5.2 7-9.5V6z'), path('M9 12l2 2 4-4')],
	personAdd: [circle(10, 8, 4), path('M3 21a7 7 0 0 1 12.5-4.3'), path('M19 14v6M16 17h6')],
	qr: [rect(4, 4, 6, 6, 1), rect(14, 4, 6, 6, 1), rect(4, 14, 6, 6, 1), path('M14 14h2v2M20 14v2M14 20h2M18 18h2v2')],
	hide: [path('M3 3l18 18'), path('M10.6 6.1A9.7 9.7 0 0 1 12 6c5 0 8.5 4.5 9.5 6-.5.8-1.5 2.1-2.9 3.3M6.6 7.6C4.6 8.9 3.1 10.8 2.5 12c1 1.5 4.5 6 9.5 6 1.6 0 3-.4 4.3-1.1'), path('M9.9 9.9a3 3 0 0 0 4.2 4.2')],
	show: [path('M2.5 12c1-1.5 4.5-6 9.5-6s8.5 4.5 9.5 6c-1 1.5-4.5 6-9.5 6s-8.5-4.5-9.5-6z'), circle(12, 12, 3)],
	attach: [path('M20 11.5 12 19.5a5 5 0 0 1-7-7l8-8a3.3 3.3 0 0 1 4.7 4.7l-8 8a1.7 1.7 0 0 1-2.4-2.4l7.3-7.3')],
	send: [path('M4 12 20 4l-6 16-2.5-6.5z')],
	plus: [path('M12 5v14M5 12h14')],
} satisfies Record<string, Shape[]>;

export type UiIconName = keyof typeof ICONS;

const props = withDefaults(defineProps<{ name: UiIconName; size?: number }>(), { size: 24 });

const shapes = computed(() => ICONS[props.name]);
</script>

<style scoped>
.ui-icon { display: block; flex: none; }
</style>
