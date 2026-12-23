import { afterEach, describe, expect, it, vi } from 'vitest';

import { createClaudeApi, PAGE_SIZE, parseRetryAfter } from './api';
import { ApiChangedError, HttpError } from './errors';
import { FakeClaude } from './testing/fake-claude';
import { conversation, id, ORG, organization } from './testing/fixtures';

function setup(count: number) {
	const chats = Array.from({ length: count }, (_, i) => conversation(i + 1));
	const fake = new FakeClaude([organization()], { [ORG]: chats });
	return { fake, api: createClaudeApi(fake.fetch) };
}

const listCalls = (fake: FakeClaude) =>
	fake.calls.filter((call) => call.method === 'GET' && call.path.includes('/chat_conversations'));

describe('listOrganizations', () => {
	it('parses the org list', async () => {
		const { api } = setup(0);
		const orgs = await api.listOrganizations();
		expect(orgs.map((org) => org.uuid)).toEqual([ORG]);
	});
});

describe('listConversations', () => {
	it('reads every page, each starting on the last chat of the one before', async () => {
		const { fake, api } = setup(250);
		const loaded: number[] = [];
		const chats = await api.listConversations(ORG, { onPage: (n) => loaded.push(n) });

		expect(chats).toHaveLength(250);
		expect(new Set(chats.map((c) => c.uuid)).size).toBe(250);
		expect(listCalls(fake).map((call) => call.path)).toEqual([
			`/api/organizations/${ORG}/chat_conversations?limit=${PAGE_SIZE}&offset=0`,
			`/api/organizations/${ORG}/chat_conversations?limit=${PAGE_SIZE}&offset=99`,
			`/api/organizations/${ORG}/chat_conversations?limit=${PAGE_SIZE}&offset=198`,
			`/api/organizations/${ORG}/chat_conversations?limit=${PAGE_SIZE}&offset=249`
		]);
		expect(loaded).toEqual([100, 199, 250]);
	});

	it('does not take a page shorter than it asked for as the end', async () => {
		const { fake } = setup(120);
		const capped: typeof fetch = (input, init) =>
			fake.fetch((input as string).replace(/limit=\d+/, 'limit=50'), init);
		expect(await createClaudeApi(capped).listConversations(ORG)).toHaveLength(120);
	});

	it.each([0, 1, 2, 99, 100, 101, 199, 200])('lists all of %i chats', async (count) => {
		expect(await setup(count).api.listConversations(ORG)).toHaveLength(count);
	});

	it('reads again when a chat moves to the top meanwhile, and misses none', async () => {
		const { fake, api } = setup(150);
		// After the first page, chat 150 gets new activity and jumps to the top, where this
		// read has already been.
		fake.beforeRequest = (call) => {
			if (call.path.endsWith('offset=99')) {
				const moved = fake.conversations(ORG).find((c) => c.uuid === id(150));
				if (moved) moved.updated_at = '2030-01-01T00:00:00.000Z';
			}
		};
		const chats = await api.listConversations(ORG);
		const ids = chats.map((c) => c.uuid);
		expect(ids).toHaveLength(150);
		expect(new Set(ids).size).toBe(150);
		expect(ids).toContain(id(150));
	});

	it('reads again when a chat is deleted elsewhere meanwhile, and misses none', async () => {
		const { fake, api } = setup(150);
		fake.beforeRequest = (call) => {
			if (call.path.endsWith('offset=99')) fake.drop(ORG, id(1));
		};
		const ids = (await api.listConversations(ORG)).map((c) => c.uuid);
		expect(ids).toHaveLength(149);
		expect(ids).toContain(id(101));
	});

	it('takes the last read as it is when the list never stops moving', async () => {
		const { fake, api } = setup(150);
		let next = 1;
		fake.beforeRequest = (call) => {
			if (call.path.endsWith('offset=99')) fake.drop(ORG, id(next++));
		};
		const ids = (await api.listConversations(ORG)).map((c) => c.uuid);
		expect(listCalls(fake).filter((call) => call.path.endsWith('offset=0'))).toHaveLength(3);
		// Dropped before the last read began: an earlier read's copy must not come back.
		expect(ids).not.toContain(id(1));
		expect(ids).not.toContain(id(2));
	});

	it('stops with ApiChangedError instead of looping when the offset is ignored', async () => {
		const { fake } = setup(150);
		const ignoringOffset: typeof fetch = (input, init) =>
			fake.fetch((input as string).replace(/offset=\d+/, 'offset=0'), init);
		const api = createClaudeApi(ignoringOffset);
		await expect(api.listConversations(ORG)).rejects.toThrow(ApiChangedError);
		expect(listCalls(fake)).toHaveLength(6);
	});

	it('stops with ApiChangedError on a chat it cannot read', async () => {
		const fake = new FakeClaude([organization()], {
			[ORG]: [conversation(1), conversation(2, { is_starred: 'no' })]
		});
		await expect(createClaudeApi(fake.fetch).listConversations(ORG)).rejects.toThrow(
			ApiChangedError
		);
	});

	it('stops with ApiChangedError when the list is wrapped in an object', async () => {
		const wrapped: typeof fetch = () => Promise.resolve(Response.json({ data: [conversation(1)] }));
		await expect(createClaudeApi(wrapped).listConversations(ORG)).rejects.toThrow(ApiChangedError);
	});

	it('stops with ApiChangedError when the answer is not JSON', async () => {
		const html: typeof fetch = () => Promise.resolve(new Response('<!doctype html><p>Login</p>'));
		await expect(createClaudeApi(html).listConversations(ORG)).rejects.toThrow(/not JSON/);
	});

	it('does not start a request once cancelled', async () => {
		const { fake, api } = setup(10);
		await expect(api.listConversations(ORG, { signal: AbortSignal.abort() })).rejects.toThrow();
		expect(fake.calls).toHaveLength(0);
	});
});

describe('requests', () => {
	it('throws HttpError with the status and Retry-After', async () => {
		const { fake, api } = setup(1);
		fake.fail('GET', /\/organizations$/, 429, { retryAfter: '30' });
		await expect(api.listOrganizations()).rejects.toMatchObject({
			name: 'HttpError',
			status: 429,
			path: '/organizations',
			retryAfterMs: 30_000
		});
	});

	it('sends the session cookie, like the claude.ai web app', async () => {
		const { fake } = setup(1);
		const spy = vi.fn(fake.fetch);
		await createClaudeApi(spy).listOrganizations();
		expect(spy).toHaveBeenCalledWith(
			'https://claude.ai/api/organizations',
			expect.objectContaining({ credentials: 'include' })
		);
	});

	it('sends delete_many with the ids in the body', async () => {
		const { fake, api } = setup(3);
		await api.deleteMany(ORG, [id(1), id(2)]);
		expect(fake.deleteCalls()).toEqual([
			{
				method: 'POST',
				path: `/api/organizations/${ORG}/chat_conversations/delete_many`,
				body: { conversation_uuids: [id(1), id(2)] }
			}
		]);
		expect(fake.conversations(ORG).map((c) => c.uuid)).toEqual([id(3)]);
	});

	it('sends a single DELETE for one chat', async () => {
		const { fake, api } = setup(2);
		await api.deleteOne(ORG, id(2));
		expect(fake.deleteCalls()).toEqual([
			{
				method: 'DELETE',
				path: `/api/organizations/${ORG}/chat_conversations/${id(2)}`,
				body: id(2)
			}
		]);
		await expect(api.deleteOne(ORG, id(2))).rejects.toThrow(HttpError);
	});
});

describe('timeouts', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Gives the request a timeout the test fires, instead of waiting for the real one. */
	function controlledTimeout(): () => void {
		const timeout = new AbortController();
		vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
		return () => timeout.abort(new DOMException('signal timed out', 'TimeoutError'));
	}

	const webkitAbortError = () => new DOMException('Fetch is aborted', 'AbortError');

	/** Like WebKit's fetch: no answer, and any abort rejects with a plain AbortError. */
	const webkitNoAnswer: typeof fetch = (_input, init) =>
		new Promise((_resolve, reject) => {
			init?.signal?.addEventListener('abort', () => reject(webkitAbortError()));
		});

	it('reports a timeout as a TimeoutError where fetch calls it an AbortError', async () => {
		const fire = controlledTimeout();
		const deleting = createClaudeApi(webkitNoAnswer).deleteMany(ORG, [id(1)]);
		fire();
		await expect(deleting).rejects.toMatchObject({ name: 'TimeoutError' });
	});

	it('reports a body that stalls as a timeout, not as an answer it cannot read', async () => {
		const fire = controlledTimeout();
		const stalling: typeof fetch = (_input, init) =>
			Promise.resolve(
				new Response(
					new ReadableStream({
						start(controller) {
							init?.signal?.addEventListener('abort', () => controller.error(webkitAbortError()));
						}
					})
				)
			);
		const listing = createClaudeApi(stalling).listOrganizations();
		fire();
		await expect(listing).rejects.toMatchObject({ name: 'TimeoutError' });
	});

	it("still reports the user's cancel as an AbortError", async () => {
		controlledTimeout();
		const user = new AbortController();
		const listing = createClaudeApi(webkitNoAnswer).listConversations(ORG, {
			signal: user.signal
		});
		user.abort();
		await expect(listing).rejects.toMatchObject({ name: 'AbortError' });
	});
});

describe('parseRetryAfter', () => {
	const now = Date.parse('2026-10-14T12:00:00Z');

	it('reads seconds', () => {
		expect(parseRetryAfter('120', now)).toBe(120_000);
		expect(parseRetryAfter('0', now)).toBe(0);
	});

	it('reads an HTTP date', () => {
		expect(parseRetryAfter('Wed, 14 Oct 2026 12:00:30 GMT', now)).toBe(30_000);
	});

	it('never returns a negative wait', () => {
		expect(parseRetryAfter('-5', now)).toBe(0);
		expect(parseRetryAfter('Wed, 14 Oct 2026 11:00:00 GMT', now)).toBe(0);
	});

	it('ignores a missing or unreadable header', () => {
		expect(parseRetryAfter(null, now)).toBeNull();
		expect(parseRetryAfter('  ', now)).toBeNull();
		expect(parseRetryAfter('soon', now)).toBeNull();
	});
});
