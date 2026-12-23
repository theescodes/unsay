import type { ClaudeApi } from './api';
import { type RetryOptions, withRetry } from './backoff';
import { HttpError, isAbortError } from './errors';
import type { Conversation } from './schemas';

/** What the user reviewed and confirmed: enough to notice if a chat changed since then. */
export interface SweepTarget {
	uuid: string;
	updated_at: string;
}

export type Outcome =
	/** Gone after the run, verified by re-reading the list. */
	| 'deleted'
	/** Already gone before we started. */
	| 'already-gone'
	/** Used again after the review (newer activity), so it was left alone. */
	| 'skipped-changed'
	/** Starred after the review, or starred without the user opting in. */
	| 'skipped-starred'
	/** Still there after every attempt. */
	| 'failed'
	/** In a delete request, but the list couldn't be read afterwards: probably gone. */
	| 'unverified'
	/** The run was cancelled, or gave up, before this chat's turn. */
	| 'not-attempted';

export interface SweepProgress {
	phase: 'checking' | 'deleting' | 'verifying' | 'retrying' | 'final';
	done: number;
	total: number;
}

export interface SweepOptions extends Pick<RetryOptions, 'sleep' | 'random'> {
	api: ClaudeApi;
	orgId: string;
	targets: readonly SweepTarget[];
	allowStarred: boolean;
	/**
	 * The chat open in this tab, if it is among the targets. Deleting it makes claude.ai close it
	 * in the page, and in one early test the page reloaded, which would end this content script.
	 * So it goes last, after everything else is verified.
	 */
	deleteLast?: string | null;
	/**
	 * Cancel: stops before the next delete request; requests in flight are not cut off. Abort
	 * without a reason, so the rejection is recognisable as an AbortError.
	 */
	signal?: AbortSignal;
	onProgress?: (progress: SweepProgress) => void;
	batchSize?: number;
}

export interface SweepResult {
	outcomes: Map<string, Outcome>;
	cancelled: boolean;
	/** What made the run give up early or kept it from verifying; null if nothing did. */
	error: unknown;
}

const BATCH_SIZE = 50;
const SINGLE_DELETE_CONCURRENCY = 3;
/**
 * Chats failing one after another, each after its own retries, before the run gives up. Without a
 * limit, an outage in a run of 1,000 chats meant thousands of requests over hours.
 */
const MAX_FAILURES_IN_A_ROW = 5;

/**
 * Deletes the confirmed chats without trusting any single response: claude.ai's delete
 * endpoints are undocumented, and delete_many accepts unknown ids without failing the batch
 * (docs/api-notes.md). Every outcome is decided by re-reading the list afterwards.
 *
 * Rejects only while nothing has been deleted yet; a later error ends the run and is returned
 * with the outcomes.
 *
 * Invariant: an id is only ever sent to a delete endpoint if it is in `targets` AND in the
 * list fetched at the start of this run, unchanged, and not starred (unless allowed).
 */
export async function runSweep(options: SweepOptions): Promise<SweepResult> {
	const { api, orgId, signal, onProgress } = options;
	const batchSize = options.batchSize ?? BATCH_SIZE;
	const retry: RetryOptions = { signal, sleep: options.sleep, random: options.random };
	// Verification ignores the cancel signal: after a cancel the user needs to know what is gone.
	const verifyRetry: RetryOptions = { sleep: options.sleep, random: options.random };
	const outcomes = new Map<string, Outcome>();
	const targets = [...new Map(options.targets.map((t) => [t.uuid, t])).values()];

	// Only the user's cancel counts as one. Any other AbortError (a browser that reports a
	// timeout that way) is a failure like the rest, settled by the fallback and the verification;
	// taken for a cancel, it would report the chats left over as "not touched".
	const isCancel = (error: unknown) => isAbortError(error) && signal?.aborted === true;

	// 1. Re-read the list: only what still exists, unchanged, is deleted.
	onProgress?.({ phase: 'checking', done: 0, total: targets.length });
	let fresh: Map<string, Conversation>;
	try {
		const list = await withRetry(() => api.listConversations(orgId, { signal }), retry);
		fresh = new Map(list.map((c) => [c.uuid, c]));
	} catch (error) {
		if (!isCancel(error)) throw error;
		for (const target of targets) outcomes.set(target.uuid, 'not-attempted');
		return { outcomes, cancelled: true, error: null };
	}
	const queue: string[] = [];
	for (const target of targets) {
		const current = fresh.get(target.uuid);
		if (!current) outcomes.set(target.uuid, 'already-gone');
		else if (current.is_starred && !options.allowStarred)
			outcomes.set(target.uuid, 'skipped-starred');
		else if (current.updated_at !== target.updated_at) outcomes.set(target.uuid, 'skipped-changed');
		else queue.push(target.uuid);
	}

	const last = options.deleteLast && queue.includes(options.deleteLast) ? options.deleteLast : null;
	const main = queue.filter((id) => id !== last);
	/** In a delete request, whatever became of it: without a verification, these may be gone. */
	const sent = new Set<string>();
	/** Had their turn in full, so still being there is a failure. */
	const attempted = new Set<string>();
	let failuresInARow = 0;

	// From here on nothing is thrown: chats may be gone, and the user needs to know which.
	const ending: { cancelled: boolean; error: unknown } = { cancelled: false, error: null };
	const ended = () => ending.cancelled || ending.error !== null;
	const end = (error: unknown) => {
		if (isCancel(error)) ending.cancelled = true;
		else ending.error ??= error;
	};

	const throwIfCancelled = () => {
		if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
	};

	/** Throws only what ends the run: a cancel, or claude.ai refusing more than this one chat. */
	async function deleteSingly(ids: readonly string[]) {
		await eachLimited(ids, SINGLE_DELETE_CONCURRENCY, async (id) => {
			throwIfCancelled();
			sent.add(id);
			try {
				await withRetry(() => api.deleteOne(orgId, id), retry);
				failuresInARow = 0;
			} catch (error) {
				if (isCancel(error) || refusesEverything(error)) throw error;
				// The chat is gone already, as after a batch that failed halfway.
				if (error instanceof HttpError && error.status === 404) return;
				// A failure of this chat alone is settled by the verification.
				if (++failuresInARow >= MAX_FAILURES_IN_A_ROW) throw error;
			}
		});
	}

	async function deleteBatch(ids: readonly string[]) {
		throwIfCancelled();
		for (const id of ids) sent.add(id);
		try {
			await withRetry(() => api.deleteMany(orgId, ids), retry);
			failuresInARow = 0;
		} catch (error) {
			if (isCancel(error) || refusesEverything(error)) throw error;
			await deleteSingly(ids);
		}
	}

	/** Which of `ids` are still in the list; null, and the end of the run, if it can't be read. */
	async function stillThere(ids: readonly string[]): Promise<Set<string> | null> {
		try {
			const list = await withRetry(() => api.listConversations(orgId), verifyRetry);
			const present = new Set(list.map((c) => c.uuid));
			return new Set(ids.filter((id) => present.has(id)));
		} catch (error) {
			end(error);
			return null;
		}
	}

	// 2. Batches through delete_many; a batch that fails outright is retried one by one.
	for (let i = 0; i < main.length && !ended(); i += batchSize) {
		const batch = main.slice(i, i + batchSize);
		if (!signal?.aborted) onProgress?.({ phase: 'deleting', done: i, total: main.length });
		try {
			await deleteBatch(batch);
		} catch (error) {
			end(error);
		}
		if (!ending.cancelled) for (const id of batch) attempted.add(id);
	}

	// 3. Verify; whatever survived gets one more try on its own, then verify again.
	onProgress?.({ phase: 'verifying', done: 0, total: main.length });
	let remaining = await stillThere(main);
	/** Sent since the last list we could read. */
	let unverified: ReadonlySet<string> = remaining ? new Set() : sent;
	const retryable = [...(remaining ?? [])].filter((id) => attempted.has(id));
	if (!ended() && retryable.length > 0) {
		onProgress?.({ phase: 'retrying', done: 0, total: retryable.length });
		try {
			await deleteSingly(retryable);
		} catch (error) {
			end(error);
		}
		const after = await stillThere(main);
		if (after) remaining = after;
		else unverified = new Set(retryable);
	}
	for (const id of main) {
		if (remaining && !remaining.has(id)) outcomes.set(id, 'deleted');
		else if (unverified.has(id)) outcomes.set(id, 'unverified');
		else outcomes.set(id, attempted.has(id) ? 'failed' : 'not-attempted');
	}

	// 4. The chat open in this tab, alone and last: if claude.ai reloads the page now, this
	// script and its results are gone, but every other chat is done and verified.
	if (last) {
		if (!ended()) {
			onProgress?.({ phase: 'final', done: 0, total: 1 });
			try {
				await deleteSingly([last]);
			} catch (error) {
				end(error);
			}
		}
		if (!sent.has(last)) outcomes.set(last, 'not-attempted');
		else {
			const left = await stillThere([last]);
			if (!left) outcomes.set(last, 'unverified');
			else if (left.size === 0) outcomes.set(last, 'deleted');
			else outcomes.set(last, ending.cancelled ? 'not-attempted' : 'failed');
		}
	}

	return { outcomes, ...ending };
}

/** Not logged in, or still rate-limited after every retry: no other chat would fare better. */
function refusesEverything(error: unknown): boolean {
	return error instanceof HttpError && (error.status === 401 || error.status === 429);
}

export function countOutcomes(outcomes: ReadonlyMap<string, Outcome>): Record<Outcome, number> {
	const counts: Record<Outcome, number> = {
		deleted: 0,
		'already-gone': 0,
		'skipped-changed': 0,
		'skipped-starred': 0,
		failed: 0,
		unverified: 0,
		'not-attempted': 0
	};
	for (const outcome of outcomes.values()) counts[outcome]++;
	return counts;
}

/**
 * Runs `task` over `items`, at most `limit` at a time. The first failure stops every worker from
 * starting another task, and is rethrown once the tasks in flight have settled: with a plain
 * Promise.all the other workers would keep sending deletes after a cancel.
 */
async function eachLimited<T>(
	items: readonly T[],
	limit: number,
	task: (item: T) => Promise<void>
): Promise<void> {
	let next = 0;
	const failures: unknown[] = [];
	const worker = async () => {
		while (failures.length === 0 && next < items.length) {
			const item = items[next++] as T;
			try {
				await task(item);
			} catch (error) {
				failures.push(error);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	if (failures.length > 0) throw failures[0];
}
