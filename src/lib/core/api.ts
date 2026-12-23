import { z } from 'zod';

import { ApiChangedError, HttpError, isAbortError } from './errors';
import {
	type Conversation,
	conversationSchema,
	type Organization,
	organizationSchema,
	parseOrThrow
} from './schemas';

/** claude.ai's internal web API, as the claude.ai web app itself uses it. */
export interface ClaudeApi {
	listOrganizations(signal?: AbortSignal): Promise<Organization[]>;
	/** Every conversation in the org, page by page. `onPage` reports how many are loaded. */
	listConversations(
		orgId: string,
		options?: { signal?: AbortSignal; onPage?: (loaded: number) => void }
	): Promise<Conversation[]>;
	deleteMany(orgId: string, ids: readonly string[]): Promise<void>;
	deleteOne(orgId: string, id: string): Promise<void>;
}

export const PAGE_SIZE = 100;
/** How often to read a list that keeps changing before taking it as it is. */
const MAX_READS = 3;
const TIMEOUT_MS = 20_000;

/**
 * `fetchImpl` is injected so tests run against an in-memory claude.ai and nothing here
 * depends on the browser. In the extension it is the content script's own fetch: same
 * origin as claude.ai, so the session cookie goes along like for the web app itself.
 *
 * Delete requests take no abort signal on purpose: a delete the server may already be
 * processing is never cut off mid-flight. Cancelling stops before the next request.
 */
export function createClaudeApi(
	fetchImpl: typeof fetch,
	baseUrl = 'https://claude.ai/api'
): ClaudeApi {
	/** The body of a 2xx answer, as text. */
	async function request(path: string, init: RequestInit = {}): Promise<string> {
		const timeout = AbortSignal.timeout(TIMEOUT_MS);
		try {
			const response = await fetchImpl(`${baseUrl}${path}`, {
				...init,
				credentials: 'include',
				headers: { 'content-type': 'application/json' },
				signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
			});
			if (!response.ok) {
				throw new HttpError(
					response.status,
					path,
					parseRetryAfter(response.headers.get('retry-after'))
				);
			}
			// Read under the same timeout: an answer whose body stalls is a timeout too, not
			// "not JSON".
			return await response.text();
		} catch (error) {
			// WebKit rejects a timed-out fetch with a plain AbortError rather than the signal's
			// TimeoutError (Chromium passes the reason on). To the deleter an AbortError is the
			// user's cancel, so a timeout taken for one ended a tester's run as "cancelled".
			if (isAbortError(error) && timeout.aborted && !init.signal?.aborted) {
				throw new DOMException(`no answer within ${TIMEOUT_MS / 1000} s: ${path}`, 'TimeoutError');
			}
			throw error;
		}
	}

	async function getJson<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
		const text = await request(path, { signal });
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			throw new ApiChangedError(path, 'the response is not JSON');
		}
		return parseOrThrow(schema, body, path);
	}

	/**
	 * One read of the list. Each page starts on the last chat of the page before: if another chat
	 * is there, the list moved in between (a chat deleted, or used and so back at the top) and one
	 * may have been skipped. With `stopIfMoved` the read then ends with null.
	 *
	 * The end is a page with nothing after that shared chat, not a page shorter than PAGE_SIZE:
	 * claude.ai may cap pages below the limit we ask for.
	 */
	async function readList(
		orgId: string,
		options: { signal?: AbortSignal; onPage?: (loaded: number) => void; stopIfMoved: boolean }
	): Promise<Conversation[] | null> {
		const byId = new Map<string, Conversation>();
		let offset = 0;
		let shared: string | null = null;
		for (;;) {
			const path = `/organizations/${orgId}/chat_conversations?limit=${PAGE_SIZE}&offset=${offset}`;
			const page = await getJson(path, z.array(conversationSchema), options.signal);
			if (options.stopIfMoved && shared !== null && page[0]?.uuid !== shared) return null;
			const before = byId.size;
			// Keyed by id: the shared chat, or one that moved, would otherwise show up twice.
			for (const conversation of page) byId.set(conversation.uuid, conversation);
			if (byId.size > before) options.onPage?.(byId.size);
			const last = page.at(-1);
			if (!last || (shared !== null && page.length === 1)) return [...byId.values()];
			// More than the shared chat, yet nothing new: the offset is being ignored. Without this
			// guard we would loop forever.
			if (byId.size === before) {
				throw new ApiChangedError(path, 'paging does not advance (offset ignored?)');
			}
			shared = last.uuid;
			offset += page.length - 1;
		}
	}

	return {
		listOrganizations: (signal) => getJson('/organizations', z.array(organizationSchema), signal),

		async listConversations(orgId, { signal, onPage } = {}) {
			for (let read = 1; read < MAX_READS; read++) {
				const chats = await readList(orgId, { signal, onPage, stopIfMoved: true });
				if (chats) return chats;
			}
			// Still moving: take the last read as it is. Never mix in chats from the earlier ones,
			// whose dates and stars may be out of date by now.
			return (await readList(orgId, { signal, onPage, stopIfMoved: false })) ?? [];
		},

		async deleteMany(orgId, ids) {
			await request(`/organizations/${orgId}/chat_conversations/delete_many`, {
				method: 'POST',
				body: JSON.stringify({ conversation_uuids: ids })
			});
		},

		async deleteOne(orgId, id) {
			// The JSON-string body comes from the MIT console script this API knowledge started
			// from; claude.ai accepted it on 2026-10-15 (docs/api-notes.md).
			await request(`/organizations/${orgId}/chat_conversations/${id}`, {
				method: 'DELETE',
				body: JSON.stringify(id)
			});
		}
	};
}

/** `Retry-After` is either seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
	if (value === null || value.trim() === '') return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const date = Date.parse(value);
	return Number.isNaN(date) ? null : Math.max(0, date - now);
}
