import { writable } from 'svelte/store';

/** The planner's full "not saved" notice. The short status's View goes to it. */
export const NOTICE_ID = 'planner-save-notice';
export const noticeOnScreen = writable(false);
